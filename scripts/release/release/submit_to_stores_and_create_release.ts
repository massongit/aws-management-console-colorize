import type { context } from "@actions/github";
import type { GitHub } from "@actions/github/lib/utils";
import type { RestEndpointMethodTypes } from "@octokit/plugin-rest-endpoint-methods";
import type {
  FirefoxAddonStoreV5Options,
  ResolvedConfig,
} from "publish-browser-extension";
import { randomUUID } from "node:crypto";
import { openAsBlob } from "node:fs";
import { basename } from "node:path";
import { setTimeout } from "node:timers/promises";
import { SignJWT } from "jose";
import {
  ChromeWebStoreV2,
  FirefoxAddonStoreV5,
  resolveConfig,
  validateConfig,
} from "publish-browser-extension";
import { z } from "zod";

// Submit to both stores, or to neither if a problem can be detected beforehand.
// Nothing can be undone on Firefox Add-ons, so it is validated first and submitted last.
// Stores which already have this version are skipped, so a failed run can be re-run.

function logStatus(browser: string, status: string) {
  console.log(`${browser}: ${status}`);
}

function logChromeStatus(status: string) {
  logStatus("Chrome", status);
}

function logFirefoxStatus(status: string) {
  logStatus("Firefox", status);
}

async function isOnChrome(
  chrome: ChromeWebStoreV2,
  version: string,
): Promise<boolean> {
  const { submittedItemRevisionStatus, publishedItemRevisionStatus } =
    await chrome.getStatus();
  const exists: boolean = [
    submittedItemRevisionStatus,
    publishedItemRevisionStatus,
  ]
    .filter(
      (revision?): boolean =>
        revision?.state !== "REJECTED" && revision?.state !== "CANCELLED",
    )
    .flatMap((revision?) => revision?.distributionChannels ?? [])
    .some(
      ({ crxVersion }: { crxVersion?: string }): boolean =>
        crxVersion === version,
    );

  if (!exists && submittedItemRevisionStatus?.state === "PENDING_REVIEW") {
    throw new Error(
      "Another version is in review on Chrome Web Store. Re-run this job after the review.",
    );
  }

  return exists;
}

async function fetchFirefox({
  path,
  options,
  body,
}: {
  path: string;
  options: FirefoxAddonStoreV5Options;
  body?: FormData;
}): Promise<Response> {
  // https://mozilla.github.io/addons-server/topics/api/auth.html
  const jwt: string = await new SignJWT()
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer(options.jwtIssuer)
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime("60s")
    .sign(new TextEncoder().encode(options.jwtSecret));

  return fetch(`https://addons.mozilla.org/api/v5/addons/${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `JWT ${jwt}` },
    body,
    signal: AbortSignal.timeout(120_000),
  });
}

async function readFirefox(response: Response): Promise<unknown> {
  if (response.ok) {
    return response.json();
  }

  throw new Error(
    `Firefox Add-ons returned ${response.status}: ${await response.text()}`,
  );
}

async function isOnFirefox({
  path,
  version,
  options,
}: {
  path: string;
  version: string;
  options: FirefoxAddonStoreV5Options;
}): Promise<boolean> {
  const response: Response = await fetchFirefox({
    path: `${path}versions/v${version}/`,
    options,
  });
  const exists: boolean = response.status !== 404;

  if (exists) {
    await readFirefox(response);
  }

  return exists;
}

async function form(
  fields: Record<string, string>,
  filePaths: Record<string, string>,
): Promise<FormData> {
  const data: FormData = new FormData();

  for (const [name, value] of Object.entries(fields)) {
    data.set(name, value);
  }

  for (const [name, path] of Object.entries(filePaths)) {
    data.set(name, await openAsBlob(path), basename(path));
  }

  return data;
}

async function pollFirefoxValidation({
  uuid,
  options,
  zipPrefix,
}: {
  uuid: string;
  options: FirefoxAddonStoreV5Options;
  zipPrefix: string;
}): Promise<FormData | undefined> {
  const upload = z
    .object({
      processed: z.boolean(),
      valid: z.boolean(),
      validation: z.unknown(),
    })
    .parse(
      await readFirefox(
        await fetchFirefox({
          path: `upload/${uuid}/`,
          options,
        }),
      ),
    );

  if (!upload.processed) {
    await setTimeout(5_000);
    return;
  }

  if (upload.valid) {
    return form({ upload: uuid }, { source: `${zipPrefix}-sources.zip` });
  }

  throw new Error(
    `Firefox package is invalid: ${JSON.stringify(upload.validation)}`,
  );
}

// Upload the package and wait for its validation, without creating a version.
// Returns the request body which creates the version.
async function prepareFirefox(
  zipPrefix: string,
  options: FirefoxAddonStoreV5Options,
): Promise<FormData> {
  const { uuid } = z
    .object({
      uuid: z.string().regex(/^[0-9a-f-]{32,36}$/i),
    })
    .parse(
      await readFirefox(
        await fetchFirefox({
          path: "upload/",
          options,
          body: await form(
            { channel: "listed" },
            { upload: `${zipPrefix}-firefox.zip` },
          ),
        }),
      ),
    );

  for (let i: number = 0; i < 60; i++) {
    const body: FormData | undefined = await pollFirefoxValidation({
      uuid,
      options,
      zipPrefix,
    });
    if (body) {
      return body;
    }
  }

  throw new Error("Timed out waiting for the Firefox package validation.");
}

async function submitToStores(version: string) {
  const zipPrefix: string = `dist/aws-management-console-colorize-${version}`;

  const { chrome: chromeOptions, firefox: options }: ResolvedConfig =
    validateConfig(
      resolveConfig({
        chrome: { zip: `${zipPrefix}-chrome.zip` },
        firefox: {
          zip: `${zipPrefix}-firefox.zip`,
          sourcesZip: `${zipPrefix}-sources.zip`,
        },
      }),
    );

  if (chromeOptions?.apiVersion !== "v2") {
    throw new Error("Chrome Web Store API v2 must be configured.");
  }

  if (!options) {
    throw new Error("Firefox Add-ons must be configured.");
  }

  // Strip one pair of braces, as publish-browser-extension does, to keep the secret's format
  const path: string = `addon/${encodeURIComponent(options.extensionId.replace(/^\{|}$/g, ""))}/`;

  const chrome: ChromeWebStoreV2 = new ChromeWebStoreV2(
    chromeOptions,
    logChromeStatus,
  );
  const firefox: FirefoxAddonStoreV5 = new FirefoxAddonStoreV5(
    options,
    logFirefoxStatus,
  );

  // Checks: nothing is submitted for review until all of these pass
  await chrome.ensureZipsExist();
  await firefox.ensureZipsExist();

  // Dry run: only checks the credentials and the add-on ID.
  // A wrong add-on ID would also make the version lookup return 404.
  await firefox.submit(true);

  const existsOnChrome: boolean = await isOnChrome(chrome, version);

  // Do not move this below chrome.submit(): if the Firefox validation failed there,
  // the version would already be submitted to Chrome Web Store only.
  const body: FormData | undefined = (await isOnFirefox({
    path,
    version,
    options: options,
  }))
    ? undefined
    : await prepareFirefox(zipPrefix, options);

  if (existsOnChrome) {
    logChromeStatus("Already submitted, skipping");
  } else {
    await chrome.submit();
  }

  if (body === undefined) {
    logFirefoxStatus("Already submitted, skipping");
    return;
  }

  await readFirefox(
    await fetchFirefox({
      path: `${path}versions/`,
      options,
      body,
    }),
  );
  logFirefoxStatus("Submitted");
}

async function createRelease({
  github,
  ctx,
  tag_name,
}: {
  github: InstanceType<typeof GitHub>;
  ctx: typeof context;
  tag_name: string;
}) {
  const createReleaseParams: RestEndpointMethodTypes["repos"]["createRelease"]["parameters"] =
    {
      owner: ctx.repo.owner,
      repo: ctx.repo.repo,
      tag_name,
      target_commitish: ctx.sha,
      generate_release_notes: true,
    };
  console.log("call repos.createRelease:", createReleaseParams);
  await github.rest.repos.createRelease(createReleaseParams);
}

export async function script(
  github: InstanceType<typeof GitHub>,
  ctx: typeof context,
) {
  const tag_name: string = z
    .string()
    .regex(/^v\d+(\.\d+)*$/)
    .parse(process.env.PACKAGE_VERSION);

  await submitToStores(tag_name.slice(1));

  // Record the version as released only after it is submitted to both stores
  await createRelease({ github, ctx, tag_name });
}
