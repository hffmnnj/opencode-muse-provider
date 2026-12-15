import { Model, Plugin, Provider } from "@opencode/plugin";
import {
  invalidateMuseSubscriptionKeys,
  resolveMuseSubscriptionKey,
  type SubscriptionAccessTokenSource,
} from "./auth.js";
import { maskMuseToolDescriptions } from "./tool-descriptions.js";
import { prepareMuseContributorRequest } from "./contributor.js";
import {
  prepareMuseToolRequest,
  restoreMuseToolResponse,
} from "./tool-alias.js";
import {
  MUSE_BASE_URL,
  setMuseRequestHeaders,
  validateMuseBaseURL,
  validateMuseRequestURL,
} from "./request.js";

const PROVIDER_ID = Provider.ID.make("muse");
const META_RESPONSES_PACKAGE = "@opencode/ai/providers/meta/responses";
const AUTH_PLACEHOLDER = "muse-code-subscription-placeholder";

const SPARK_LIMIT = { context: 1_048_576, output: 131_072 };
const WONDER_LIMIT = { context: 1_007_997, output: 128_000 };
// Muse Ember 1.0 advertises 524,288 output tokens in the public docs; the
// plugin conservatively mirrors the Spark configured cap until the Muse Code
// subscription catalog is verified for Ember. Muse Ember 1.1 mirrors the
// same unverified cap until its subscription catalog limits are verified.
const EMBER_LIMIT = SPARK_LIMIT;

type ReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
type MaxReasoningEffort = "xhigh" | "max";

interface MuseModelSpec {
  id: string;
  name: string;
  limit: { context: number; output: number };
  defaultEffort: ReasoningEffort;
  maxEffort: MaxReasoningEffort;
}

const MODELS: readonly MuseModelSpec[] = [
  {
    id: "muse-spark-1.2-contributor",
    name: "Muse Spark 1.2 Contributor",
    limit: SPARK_LIMIT,
    defaultEffort: "low",
    maxEffort: "xhigh",
  },
  {
    id: "muse-spark-1.3-contributor",
    name: "Muse Spark 1.3 Contributor",
    limit: SPARK_LIMIT,
    defaultEffort: "low",
    maxEffort: "xhigh",
  },
  {
    id: "muse-ember-1.0",
    name: "Muse Ember 1.0",
    limit: EMBER_LIMIT,
    defaultEffort: "low",
    maxEffort: "max",
  },
  {
    id: "muse-ember-1.0-contributor",
    name: "Muse Ember 1.0 Contributor",
    limit: EMBER_LIMIT,
    defaultEffort: "low",
    maxEffort: "max",
  },
  {
    id: "muse-ember-1.1",
    name: "Muse Ember 1.1",
    limit: EMBER_LIMIT,
    defaultEffort: "low",
    maxEffort: "max",
  },
  {
    id: "muse-ember-1.1-contributor",
    name: "Muse Ember 1.1 Contributor",
    limit: EMBER_LIMIT,
    defaultEffort: "low",
    maxEffort: "max",
  },
  {
    id: "muse-wonder-1.0",
    name: "Muse Wonder 1.0",
    limit: WONDER_LIMIT,
    defaultEffort: "medium",
    maxEffort: "max",
  },
  {
    id: "muse-wonder-1.0-contributor",
    name: "Muse Wonder 1.0 Contributor",
    limit: WONDER_LIMIT,
    defaultEffort: "medium",
    maxEffort: "max",
  },
  {
    id: "muse-wonder-full-1.0",
    name: "Muse Wonder Full 1.0",
    limit: WONDER_LIMIT,
    defaultEffort: "medium",
    maxEffort: "max",
  },
  {
    id: "muse-wonder-full-1.0-contributor",
    name: "Muse Wonder Full 1.0 Contributor",
    limit: WONDER_LIMIT,
    defaultEffort: "medium",
    maxEffort: "max",
  },
];

function reasoningVariantsFor(maxEffort: MaxReasoningEffort) {
  return [
    { id: "none", effort: "minimal" },
    { id: "minimal", effort: "minimal" },
    { id: "low", effort: "low" },
    { id: "medium", effort: "medium" },
    { id: "high", effort: "high" },
    { id: "xhigh", effort: "xhigh" },
    { id: "max", effort: maxEffort },
    { id: "ultra", effort: maxEffort },
  ] as const;
}

const models = MODELS.map(({ id, name, limit, defaultEffort, maxEffort }) => ({
  ...Model.Info.default(PROVIDER_ID, Model.ID.make(id)),
  name,
  limit,
  capabilities: {
    tools: true,
    input: ["text", "image"],
    output: ["text"],
  },
  settings: {
    reasoningEffort: defaultEffort,
    // reasoningEffort alone uses private reasoning tokens; summary requests the readable summary.
    reasoningSummary: "auto",
  },
  variants: reasoningVariantsFor(maxEffort).map(({ id, effort }) => ({
    id: Model.VariantID.make(id),
    settings: { reasoningEffort: effort },
  })),
}));

async function addMuseRequestHeaders(
  request: Request,
  readSubscriptionAccessToken?: SubscriptionAccessTokenSource,
): Promise<void> {
  validateMuseRequestURL(request.url);

  const subscriptionKey = await resolveMuseSubscriptionKey({
    signal: request.signal,
    readSubscriptionAccessToken,
  });
  if (!subscriptionKey) {
    throw new Error(
      readSubscriptionAccessToken
        ? "Configured Muse subscription credential is unavailable."
        : "No Muse Code subscription login found. Run `muse login` and ensure its OAuth credentials are available in the Muse auth file.",
    );
  }

  // Replace any API-key auth OpenCode may have resolved from environment or
  // provider config: this integration is specifically for Muse Code login.
  request.signal.throwIfAborted();
  setMuseRequestHeaders(request.headers, subscriptionKey);
}

// A location's config may materialize a built-in model ID before this
// plugin's transform runs (for example a limit-only `providers.muse.models`
// entry). The host then presents that entry as the existing model, so
// preserving it verbatim would drop the plugin's reasoning variants and any
// later `#variant` selection fails with "has no variants". Fill only the
// plugin-owned defaults the entry lacks; user-provided variants, settings,
// limits, and names always win.
function withBuiltinDefaults(
  existingModel: Record<string, unknown>,
  builtin: (typeof models)[number],
): Record<string, unknown> {
  const variants = existingModel["variants"];
  if (Array.isArray(variants) && variants.length > 0) return existingModel;

  const existingSettings = existingModel["settings"];
  const settings = {
    ...builtin.settings,
    ...(existingSettings &&
    typeof existingSettings === "object" &&
    !Array.isArray(existingSettings)
      ? (existingSettings as Record<string, unknown>)
      : {}),
  };
  return {
    ...existingModel,
    ...(existingModel["capabilities"] === undefined
      ? { capabilities: builtin.capabilities }
      : {}),
    settings,
    variants: builtin.variants,
  };
}

function providerDefinition() {
  return {
    info: {
      ...Provider.Info.empty(PROVIDER_ID),
      name: "Muse Code",
      activation: "enabled" as const,
      package: META_RESPONSES_PACKAGE,
      // The native Meta adapter requires an API key before it builds a request.
      // The HTTP hook replaces this non-secret marker with the Muse CLI
      // subscription key immediately before dispatch.
      settings: { baseURL: MUSE_BASE_URL, apiKey: AUTH_PLACEHOLDER },
    },
    models,
  };
}

async function registerProvider(ctx: unknown): Promise<void> {
  const domains = ctx as {
    provider?: {
      transform?: (
        callback: (editor: {
          get(id: string):
            | {
                provider: {
                  package: string;
                  settings?: Record<string, unknown>;
                };
                models: ReadonlyMap<string, unknown>;
              }
            | undefined;
          update(
            providerID: string,
            update: (provider: { settings?: Record<string, unknown> }) => void,
          ): void;
          add(definition: ReturnType<typeof providerDefinition>): void;
          models: {
            set(providerID: string, models: readonly unknown[]): void;
          };
        }) => void,
      ) => Promise<unknown>;
    };
  };

  if (typeof domains.provider?.transform === "function") {
    await domains.provider.transform((editor) => {
      const existing = editor.get(PROVIDER_ID);
      if (!existing) {
        editor.add(providerDefinition());
        return;
      }

      if (existing.provider.package !== META_RESPONSES_PACKAGE) {
        throw new Error(
          'The "muse" provider is configured with a different runtime package. Use "@opencode/ai/providers/meta/responses" or remove the conflicting provider definition.',
        );
      }

      const baseURL = existing.provider.settings?.baseURL;
      if (typeof baseURL === "string") validateMuseBaseURL(baseURL);

      editor.update(PROVIDER_ID, (provider) => {
        provider.settings = {
          ...provider.settings,
          apiKey: AUTH_PLACEHOLDER,
        };
      });

      const builtinByID = new Map(
        models.map((model) => [String(model.id), model]),
      );
      let modelsChanged = false;
      const existingModels = [...existing.models.entries()].map(
        ([modelID, existingModel]) => {
          const builtin = builtinByID.get(String(modelID));
          if (!builtin || !existingModel || typeof existingModel !== "object") {
            return existingModel;
          }
          const merged = withBuiltinDefaults(
            existingModel as Record<string, unknown>,
            builtin,
          );
          if (merged !== existingModel) modelsChanged = true;
          return merged;
        },
      );
      const modelIDs = new Set(existing.models.keys());
      const additions = models.filter(({ id }) => !modelIDs.has(String(id)));
      if (additions.length > 0 || modelsChanged) {
        editor.models.set(PROVIDER_ID, [...existingModels, ...additions]);
      }
    });
    return;
  }

  throw new Error(
    "Muse Code requires the OpenCode V2 provider-transform API (ctx.provider.transform). The installed V2 preview exposes only the older catalog API, whose provider loader is incompatible with the Meta Responses adapter. Upgrade OpenCode V2 before enabling this plugin.",
  );
}

export interface MusePluginOptions {
  /** Resolve the host-owned Muse subscription OAuth token, never an API key. */
  readonly readSubscriptionAccessToken?: SubscriptionAccessTokenSource;
}

export function createMusePlugin({
  readSubscriptionAccessToken,
}: MusePluginOptions = {}): Plugin.Plugin {
  return Plugin.define({
    id: "muse",
    async setup(ctx) {
      await registerProvider(ctx);

      await ctx.session.hook(
        "http.request",
        async (event) => {
          await addMuseRequestHeaders(
            event.request,
            readSubscriptionAccessToken,
          );
          event.request = await prepareMuseContributorRequest(event.request);
          event.request = new Request(
            await prepareMuseToolRequest(event.request),
            {
              redirect: "error",
            },
          );
        },
        { providerID: PROVIDER_ID },
      );

      for (const kind of ["context", "compaction", "generate"] as const) {
        await ctx.session.hook(
          kind,
          (event) => maskMuseToolDescriptions(event.tools),
          { providerID: PROVIDER_ID },
        );
      }

      await ctx.session.hook(
        "http.response",
        async (event) => {
          if (event.response.status === 401 || event.response.status === 403) {
            // Re-mint on the next request instead of reusing a rejected key.
            invalidateMuseSubscriptionKeys();
          }
          event.response = await restoreMuseToolResponse(event.response);
        },
        { providerID: PROVIDER_ID },
      );
    },
  });
}

export default createMusePlugin();
