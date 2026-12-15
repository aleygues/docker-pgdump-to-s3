import { exec } from "child_process";
import { format, subDays } from "date-fns";
import { CronJob } from "cron";
import fs from "fs";
import path from "path";
import {
  S3Client,
  PutObjectCommand,
  PutObjectCommandInput,
  ListObjectsCommandInput,
  ListObjectsCommand,
  DeleteObjectsCommandInput,
  DeleteObjectsCommand,
} from "@aws-sdk/client-s3";

const DUMPS_PATH = process.env.DUMPS_PATH || `/dumps`;
const DATETIME_FORMAT = "yyyy-MM-dd_HH-mm-ss";
const DAILY_FORMAT = "yyyy-MM-dd";
const HOURLY_FORMAT = "yyyy-MM-dd_HH";

// if needed, we should create the dumps folder
if (!fs.existsSync(DUMPS_PATH)) {
  console.log(`Dumps folder has been created (${DUMPS_PATH})`);
  fs.mkdirSync(DUMPS_PATH, { recursive: true });
}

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

// start cron job (run every hour)
new CronJob(
  "*/1 * * * *",
  dump,
  () => {
    console.log(`Dump job has been completed`);
  },
  false,
  "Europe/Paris",
).start();

// run a sh command as a Promise, it returns a promise with the output
function sh(command: string, cwd: string) {
  return new Promise((resolve, reject) => {
    exec(command, { cwd }, (error, stdout, stderr) => {
      if (error) {
        console.log(`error: ${error.message}`);
        return reject(stderr || error.message);
      }
      resolve(stdout);
    });
  });
}

// run the dump routine
async function dump() {
  const routineDatetime = new Date().toISOString();
  const routinePath = path.join(DUMPS_PATH, routineDatetime);

  // clean dumps folder
  try {
    await clearDumpsFolder();
    console.log(`Dumps folder has been cleaned`);
  } catch {
    console.error(`Unable to clean dumps folder`);
  }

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

    try {
      if (!fs.existsSync(routinePath)) {
        fs.mkdirSync(routinePath, { recursive: true });
      }
      const dumpPath = path.join(
        routinePath,
        `pgdump_${container.prefix}_${format(new Date(), DATETIME_FORMAT)}.sql`,
      );
      console.log(
        `Generating dump for container ${container.id.slice(0, 12)} -> ${dumpPath}`,
      );
      await sh(
        `docker exec ${container.id} pg_dumpall -c -U ${container.username} > "${dumpPath}"`,
        ".",
      );
      console.log(
        `Dump of container ${container.id} has been generated, pushing`,
      );

      // here we may think it's OK!
      try {
        await pushDump(dumpPath, container.prefix, container.daysRetention);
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
      } catch {
        console.error(`Unable to push ${dumpPath}`);
      } finally {
        try {
          fs.rmSync(dumpPath, { force: true });
          console.log(
            `Dump of container ${container.id} has been deleted locally`,
          );
        } catch (e) {
          console.error(
            `Unable to delete locally dump of container ${container.id}`,
          );
        }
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

async function pushDump(path: string, prefix: string, daysRetention: number) {
  // first, push new dump
  const fileContent = fs.readFileSync(path);
  const filename = path.split("/").pop();

  const bucketParams: PutObjectCommandInput = {
    Bucket: process.env.S3_BUCKET_NAME,
    Key: filename,
    Body: fileContent,
  };

  const result = await s3?.send(new PutObjectCommand(bucketParams));

  if (
    !result ||
    (result.$metadata.httpStatusCode && result.$metadata.httpStatusCode > 299)
  ) {
    throw new Error();
  }

  // if it succeed, we should delete the old ones
  try {
    const fileContent = fs.readFileSync(path);
    const filename = path.split("/").pop();

    const bucketParams: PutObjectCommandInput = {
      Bucket: process.env.S3_BUCKET_NAME,
      Key: filename,
      Body: fileContent,
    };

    const result = await s3?.send(new PutObjectCommand(bucketParams));

    if (
      !result ||
      (result.$metadata.httpStatusCode && result.$metadata.httpStatusCode > 299)
    ) {
      console.error(`Unable to push ${filename}`);
      return;
    }
  } catch (e) {
    console.error(`Unable to push`);
    return;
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

async function clearDumpsFolder() {
  const entries = fs.readdirSync(DUMPS_PATH, { withFileTypes: true });
  const folders = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  // Keep the most recent existing folder (very previous run) and delete older ones (N-1, etc.)
  const foldersToDelete = folders.slice(0, -1);

  for (const folder of foldersToDelete) {
    try {
      fs.rmSync(path.join(DUMPS_PATH, folder), {
        recursive: true,
        force: true,
      });
    } catch (e) {
      console.error(`Unable to delete ${folder} in dumps folder`);
    }
  }
}
