import type { context } from "@actions/github";
import type { GitHub } from "@actions/github/lib/utils";
import type { RestEndpointMethodTypes } from "@octokit/plugin-rest-endpoint-methods";
import type {
  ChromeWebStoreV2Options,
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

class ChromeStore extends ChromeWebStoreV2 {
  constructor(options: ChromeWebStoreV2Options) {
    super(options, ChromeStore.logStatus);
  }

  static logStatus(status: string) {
    logStatus("Chrome", status);
  }

  async isSubmitted(version: string): Promise<boolean> {
    const { submittedItemRevisionStatus, publishedItemRevisionStatus } =
      await this.getStatus();

    for (const revision of [
      submittedItemRevisionStatus,
      publishedItemRevisionStatus,
    ]) {
      if (revision === undefined) {
        continue;
      }

      const state = revision.state;

      if (state === "REJECTED" || state === "CANCELLED") {
        continue;
      }

      const distributionChannels = revision.distributionChannels;

      if (distributionChannels === undefined) {
        continue;
      }

      for (const { crxVersion } of distributionChannels) {
        if (crxVersion === version) {
          return true;
        }
      }
    }

    if (submittedItemRevisionStatus?.state !== "PENDING_REVIEW") {
      return false;
    }

    throw new Error(
      "Another version is in review on Chrome Web Store. Re-run this job after the review.",
    );
  }
}

// Adds what publish-browser-extension cannot do: look up a version, and
// validate a package without creating a version, to create it later.
class FirefoxStore extends FirefoxAddonStoreV5 {
  private readonly addonPath: string;

  // https://mozilla.github.io/addons-server/topics/api/addons.html#upload-create
  private readonly uploadCreatedSchema = z.object({
    uuid: z.string().regex(/^[0-9a-f-]{32,36}$/i),
  });

  // https://mozilla.github.io/addons-server/topics/api/addons.html#upload-detail
  private readonly uploadSchema = z.object({
    processed: z.boolean(),
    valid: z.boolean(),
    validation: z.json(),
  });

  constructor(options: FirefoxAddonStoreV5Options) {
    super(options, FirefoxStore.logStatus);

    this.requireSourcesZip(options.sourcesZip);

    // Strip one pair of braces, as publish-browser-extension does, to keep the secret's format
    this.addonPath = `addon/${encodeURIComponent(options.extensionId.replace(/^\{|}$/g, ""))}/`;
  }

  static logStatus(status: string) {
    logStatus("Firefox", status);
  }

  // Upload the package and wait for its validation, without creating a version.
  // Returns the request body which creates the version.
  async validate(): Promise<FormData> {
    const { uuid }: z.infer<typeof this.uploadCreatedSchema> =
      await this.postUpload(
        await this.form(
          { channel: this.options.channel },
          { upload: this.options.zip },
        ),
      );

    for (let i: number = 0; i < 60; i++) {
      const body: FormData | undefined = await this.pollValidation(uuid);

      if (body) {
        return body;
      }
    }

    throw new Error("Timed out waiting for the Firefox package validation.");
  }

  async isSubmitted(version: string): Promise<boolean> {
    const response: Response = await this.getVersion(version);

    const exists: boolean = response.status !== 404;

    if (exists) {
      await this.ensureOk(response);
    }

    await response.body?.cancel();
    return exists;
  }

  async createVersion(body: FormData) {
    await this.postVersion(body);
    this.setStatus("Submitted");
  }

  private requireSourcesZip(sourcesZip?: string): sourcesZip is string {
    if (sourcesZip !== undefined) {
      return true;
    }

    throw new Error("Firefox sources zip must be configured.");
  }

  private async ensureOk(response: Response) {
    if (!response.ok) {
      throw new Error(
        `Firefox Add-ons returned ${response.status}: ${await response.text()}`,
      );
    }
  }

  private async parse<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
    await this.ensureOk(response);
    return schema.parse(await response.json());
  }

  private async request(path: string, body?: FormData): Promise<Response> {
    // https://mozilla.github.io/addons-server/topics/api/auth.html
    const jwt: string = await new SignJWT()
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuer(this.options.jwtIssuer)
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime("60s")
      .sign(new TextEncoder().encode(this.options.jwtSecret));

    return fetch(`https://addons.mozilla.org/api/v5/addons/${path}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `JWT ${jwt}` },
      body,
      signal: AbortSignal.timeout(120_000),
    });
  }

  // https://mozilla.github.io/addons-server/topics/api/addons.html#upload-detail
  private async getUpload(
    uuid: string,
  ): Promise<z.infer<typeof this.uploadSchema>> {
    return await this.parse(
      await this.request(`upload/${uuid}/`),
      this.uploadSchema,
    );
  }

  // https://mozilla.github.io/addons-server/topics/api/addons.html#upload-create
  private async postUpload(
    body: FormData,
  ): Promise<z.infer<typeof this.uploadCreatedSchema>> {
    return await this.parse(
      await this.request("upload/", body),
      this.uploadCreatedSchema,
    );
  }

  // https://mozilla.github.io/addons-server/topics/api/addons.html#version-detail
  private async getVersion(version: string): Promise<Response> {
    return await this.request(`${this.addonPath}versions/v${version}/`);
  }

  // https://mozilla.github.io/addons-server/topics/api/addons.html#version-create
  private async postVersion(body: FormData) {
    const response: Response = await this.request(
      `${this.addonPath}versions/`,
      body,
    );
    await this.ensureOk(response);
    await response.body?.cancel();
  }

  private async form(
    fields: Record<string, string>,
    filePaths: Record<string, string>,
  ): Promise<FormData> {
    const data: FormData = new FormData();

    for (const [name, value] of Object.entries<string>(fields)) {
      data.set(name, value);
    }

    for (const [name, path] of Object.entries<string>(filePaths)) {
      data.set(name, await openAsBlob(path), basename(path));
    }

    return data;
  }

  private async pollValidation(uuid: string): Promise<FormData | undefined> {
    const upload: z.infer<typeof this.uploadSchema> =
      await this.getUpload(uuid);

    if (!upload.processed) {
      await setTimeout(5_000);
      return;
    }

    if (upload.valid && this.requireSourcesZip(this.options.sourcesZip)) {
      return this.form({ upload: uuid }, { source: this.options.sourcesZip });
    }

    throw new Error(
      `Firefox package is invalid: ${JSON.stringify(upload.validation)}`,
    );
  }
}

async function submitToStores(version: string) {
  const zipPrefix: string = `dist/aws-management-console-colorize-${version}`;

  const { chrome: chromeOptions, firefox: firefoxOptions }: ResolvedConfig =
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

  if (firefoxOptions === undefined) {
    throw new Error("Firefox Add-ons must be configured.");
  }

  const chrome: ChromeStore = new ChromeStore(chromeOptions);
  const firefox: FirefoxStore = new FirefoxStore(firefoxOptions);

  // Checks: nothing is submitted for review until all of these pass
  await chrome.ensureZipsExist();
  await firefox.ensureZipsExist();

  // Dry run: only checks the credentials and the add-on ID.
  // A wrong add-on ID would also make the version lookup return 404.
  await firefox.submit(true);

  const existsOnChrome: boolean = await chrome.isSubmitted(version);

  // Do not move this below chrome.submit(): if the Firefox validation failed there,
  // the version would already be submitted to Chrome Web Store only.
  const firefoxVersionForm: FormData | undefined = (await firefox.isSubmitted(
    version,
  ))
    ? undefined
    : await firefox.validate();

  if (existsOnChrome) {
    ChromeStore.logStatus("Already submitted, skipping");
  } else {
    await chrome.submit();
  }

  if (firefoxVersionForm === undefined) {
    FirefoxStore.logStatus("Already submitted, skipping");
    return;
  }

  await firefox.createVersion(firefoxVersionForm);
}

function logStatus(browser: string, status: string) {
  console.log(`${browser}: ${status}`);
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
