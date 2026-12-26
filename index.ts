import { exec, spawn } from "child_process";
import { format, subDays } from "date-fns";
import { CronJob } from "cron";
import {
  S3Client,
  ListObjectsCommandInput,
  ListObjectsCommand,
  DeleteObjectsCommandInput,
  DeleteObjectsCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
} from "@aws-sdk/client-s3";

const DATETIME_FORMAT = "yyyy-MM-dd_HH-mm-ss";
const DAILY_FORMAT = "yyyy-MM-dd";
const HOURLY_FORMAT = "yyyy-MM-dd_HH";
// minimum size of a multipart part (except the last one)
const PART_SIZE = 5 * 1024 * 1024;

// prepare s3
const s3 =
  process.env.S3_API_KEY &&
  process.env.S3_API_SECRET &&
  process.env.S3_API_ENDPOINT &&
  process.env.S3_BUCKET_NAME
    ? new S3Client({
        credentials: {
          accessKeyId: process.env.S3_API_KEY,
          secretAccessKey: process.env.S3_API_SECRET,
        },
        region: process.env.S3_REGION,
        endpoint: process.env.S3_API_ENDPOINT,
        forcePathStyle: true,
      })
    : undefined;

console.log(
  `S3 client ${s3 ? "configured" : "NOT configured"} (endpoint=${process.env.S3_API_ENDPOINT}, bucket=${process.env.S3_BUCKET_NAME}, key=${!!process.env.S3_API_KEY})`,
);

// flag to prevent concurrent runs
let isDumpRunning = false;

// start cron job (run every hour)
new CronJob(
  "*/1 * * * *",
  () => {
    if (isDumpRunning) {
      console.log(`Previous dump job still running, skipping this run`);
      return;
    }
    dump();
  },
  () => {
    console.log(`Dump job has been completed`);
  },
  false,
  "Europe/Paris",
).start();

// run the dump routine immediately at startup, unless disabled
const runOnStartup = !["false", "0"].includes(
  (process.env.RUN_ON_STARTUP ?? "true").toLowerCase(),
);
if (runOnStartup) {
  console.log(
    `Running dump routine at startup (set RUN_ON_STARTUP=false to disable)`,
  );
  dump();
}

// run a sh command as a Promise, it returns a promise with the output
function sh(command: string, cwd: string) {
  return new Promise((resolve, reject) => {
    exec(
      command,
      { cwd, maxBuffer: 1024 * 1024 * 100 }, // 100 MB buffer
      (error, stdout, stderr) => {
        if (error) {
          console.log(`error: ${error.message}`);
          return reject(stderr || error.message);
        }
        resolve(stdout);
      },
    );
  });
}

// run the dump routine
async function dump() {
  if (isDumpRunning) {
    console.log(`Dump already running, skipping`);
    return;
  }
  isDumpRunning = true;

  try {
    await dumpRoutine();
  } catch (e) {
    console.error(`Dump routine failed`, e);
  } finally {
    isDumpRunning = false;
  }
}

// run the dump routine (isDumpRunning is managed by the caller)
async function dumpRoutine() {
  // get all containers ids with fr.aleygues.pgdump label
  let containersIds: string[] = [];
  {
    const output = (await sh(
      "docker ps -q -f 'label=fr.aleygues.pgdump'",
      ".",
    )) as string;
    containersIds = output
      .split("\n")
      .map((e) => e.trim())
      .filter((e) => !!e);
  }

  console.log(
    `${containersIds.length} container(s) to dump found: ${containersIds.join(", ")}`,
  );
  if (!containersIds.length) {
    return;
  }

  // inspect these containers to get labels information
  let containersData: {
    id: string;
    username: string;
    prefix: string;
    frequency: "daily" | "hourly" | "weekly";
    daysRetention: number;
  }[] = [];
  try {
    const output = (await sh(
      `docker inspect ${containersIds.join(" ")}`,
      ".",
    )) as string;
    const json = JSON.parse(output);

    const passedPrefixes: string[] = [];
    for (const container of json) {
      const labels = container.Config.Labels;

      if ("fr.aleygues.pgdump" in labels === false) {
        console.warn(`Container ${container.Id} does not has pgdump label`);
        continue;
      }

      if (
        typeof labels["fr.aleygues.pgdump.username"] !== "string" ||
        !labels["fr.aleygues.pgdump.username"]
      ) {
        console.error(
          `Container ${container.Id} must have pgdump.username label`,
        );
        continue;
      }

      if (
        typeof labels["fr.aleygues.pgdump.prefix"] !== "string" ||
        !labels["fr.aleygues.pgdump.prefix"]
      ) {
        console.error(
          `Container ${container.Id} must have pgdump.prefix label`,
        );
        continue;
      }

      const prefix = labels["fr.aleygues.pgdump.prefix"];
      if (passedPrefixes.includes(prefix)) {
        console.error(`Container ${container.Id} uses a prefix already used`);
        continue;
      }

      if (
        typeof labels["fr.aleygues.pgdump.frequency"] === "string" &&
        ["daily", "hourly", "weekly"].includes(
          labels["fr.aleygues.pgdump.frequency"],
        ) === false
      ) {
        console.error(
          `Container ${container.Id} uses a frequency that does not exist (${labels["fr.aleygues.pgdump.frequency"]})`,
        );
        continue;
      }

      if (
        typeof labels["fr.aleygues.pgdump.daysRetention"] === "string" &&
        /^[0-9]+$/.test(labels["fr.aleygues.pgdump.daysRetention"]) === false
      ) {
        console.error(
          `Container ${container.Id} uses an invalid pgdump.daysRetention value`,
        );
        continue;
      }

      containersData.push({
        id: container.Id,
        username: labels["fr.aleygues.pgdump.username"],
        prefix: labels["fr.aleygues.pgdump.prefix"],
        frequency: labels["fr.aleygues.pgdump.frequency"] || "daily",
        daysRetention: labels["fr.aleygues.pgdump.daysRetention"]
          ? Number(labels["fr.aleygues.pgdump.daysRetention"])
          : 7,
      });
    }

    console.log(
      `Parsed ${containersData.length} container(s) with valid pgdump labels:`,
    );
    for (const c of containersData) {
      console.log(
        `  - ${c.id.slice(0, 12)} prefix=${c.prefix} user=${c.username} freq=${c.frequency} retention=${c.daysRetention}d`,
      );
    }
  } catch (e) {
    console.error(`Unable to inspect containers`, e);
    return;
  }

  // generate dumps
  let remoteDumps: string[] = [];
  try {
    remoteDumps = await getRemoteDumps();
    console.log(`Found ${remoteDumps.length} remote dump(s) in bucket`);
  } catch (e) {
    console.error(`Unable to list all s3 objects`, e);
    return;
  }
  for (const container of containersData) {
    // we should check if we need to generate the dump
    const searchKey = `pgdump_${container.prefix}_${format(
      new Date(),
      container.frequency === "daily" ? DAILY_FORMAT : HOURLY_FORMAT,
    )}`;

    console.log(
      `Checking container ${container.id.slice(0, 12)} (prefix=${container.prefix}), searchKey=${searchKey}`,
    );

    if (remoteDumps.find((dump) => dump.startsWith(searchKey))) {
      console.log(`A dump already exists for ${searchKey}, skipping`);
      continue;
    }

    const key = `pgdump_${container.prefix}_${format(new Date(), DATETIME_FORMAT)}.sql`;
    try {
      console.log(
        `Streaming dump of container ${container.id.slice(0, 12)} -> s3://${process.env.S3_BUCKET_NAME}/${key}`,
      );
      await streamDumpToS3(container, key);
      console.log(
        `Dump of container ${container.id} has been pushed, cleaning`,
      );

      try {
        await clearDumps(
          container.prefix,
          container.daysRetention,
          remoteDumps,
        );
        console.log(
          `Dumps starting with pgdump_${container.prefix} and older than ${container.daysRetention} days has been deleted`,
        );
      } catch {
        console.error(
          `Unable to clean old dumps for prefix ${container.prefix} and days retention of ${container.daysRetention}`,
        );
      }
    } catch (e) {
      console.debug(`Error is: `, e);
      console.error(`Error dumping container ${container.id}`);
      continue;
    }
  }
}

async function getRemoteDumps(): Promise<string[]> {
  const bucketParams: ListObjectsCommandInput = {
    Bucket: process.env.S3_BUCKET_NAME,
  };

  const result = await s3?.send(new ListObjectsCommand(bucketParams));

  if (
    !result ||
    (result.$metadata.httpStatusCode && result.$metadata.httpStatusCode > 299)
  ) {
    throw new Error();
  }

  return result.Contents?.map((content) => content.Key ?? "") ?? [];
}

// stream the dump of a container directly to S3 (multipart upload),
// without writing anything to the local filesystem
async function streamDumpToS3(
  container: { id: string; username: string },
  key: string,
) {
  if (!s3) {
    throw new Error(`S3 client is not configured`);
  }
  const Bucket = process.env.S3_BUCKET_NAME;

  const createResult = await s3.send(
    new CreateMultipartUploadCommand({ Bucket, Key: key }),
  );
  const UploadId = createResult.UploadId;
  if (!UploadId) {
    throw new Error(`Unable to start multipart upload for ${key}`);
  }

  const abort = async () => {
    try {
      await s3.send(
        new AbortMultipartUploadCommand({ Bucket, Key: key, UploadId }),
      );
    } catch (e) {
      console.error(`Unable to abort multipart upload for ${key}`, e);
    }
  };

  const child = spawn("docker", [
    "exec",
    container.id,
    "pg_dumpall",
    "-c",
    "-U",
    container.username,
  ]);
  let stderr = "";
  child.stderr.on("data", (data) => (stderr += data.toString()));
  const closed = new Promise<number>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });

  try {
    const parts: { ETag: string; PartNumber: number }[] = [];
    let partNumber = 1;
    let buffer = Buffer.alloc(0);

    const uploadPart = async (body: Buffer) => {
      const result = await s3.send(
        new UploadPartCommand({
          Bucket,
          Key: key,
          UploadId,
          PartNumber: partNumber,
          Body: body,
        }),
      );
      parts.push({ ETag: result.ETag ?? "", PartNumber: partNumber });
      partNumber++;
    };

    for await (const chunk of child.stdout) {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= PART_SIZE) {
        await uploadPart(buffer.subarray(0, PART_SIZE));
        buffer = buffer.subarray(PART_SIZE);
      }
    }
    if (buffer.length > 0) {
      await uploadPart(buffer);
    }

    // only complete the upload if pg_dumpall exited successfully
    const exitCode = await closed;
    if (exitCode !== 0) {
      throw new Error(
        `pg_dumpall exited with code ${exitCode}: ${stderr || "no stderr output"}`,
      );
    }
    if (parts.length === 0) {
      throw new Error(`pg_dumpall produced no output`);
    }

    await s3.send(
      new CompleteMultipartUploadCommand({
        Bucket,
        Key: key,
        UploadId,
        MultipartUpload: { Parts: parts },
      }),
    );
  } catch (e) {
    child.kill();
    await abort();
    throw e;
  }
}

async function clearDumps(
  prefix: string,
  daysRetention: number,
  remoteDumps: string[],
) {
  const fullPrefixWithUnderscore = `pgdump_${prefix}_`;
  const dumps = remoteDumps.filter((dump) =>
    dump.startsWith(fullPrefixWithUnderscore),
  );

  const minDatetime = `${fullPrefixWithUnderscore}${format(
    subDays(new Date(), daysRetention),
    DATETIME_FORMAT,
  )}.sql`;

  const dumpsToDelete = dumps.filter((dump) => dump < minDatetime);

  if (dumpsToDelete.length) {
    const bucketParams: DeleteObjectsCommandInput = {
      Bucket: process.env.S3_BUCKET_NAME,
      Delete: {
        Objects: dumpsToDelete.map((dump) => ({
          Key: dump,
        })),
      },
    };

    const result = await s3?.send(new DeleteObjectsCommand(bucketParams));

    if (
      !result ||
      (result.$metadata.httpStatusCode && result.$metadata.httpStatusCode > 299)
    ) {
      throw new Error();
    }
  }
}
