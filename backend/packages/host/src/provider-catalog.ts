import {
  DEFAULT_MODELS,
  isLocalProvider,
  listProviders,
  localProviderDef,
  snapshotCatalog,
} from "@engbench/core";
import type { ProviderCatalogEntry } from "@engbench/protocol/host-api/types";

export function defaultModelForProvider(
  providerId: string,
): string | undefined {
  return DEFAULT_MODELS[providerId];
}

/** The same parsed models.dev snapshot used by Werk and the model resolver. */
export function listRuntimeProviderCatalog(): ProviderCatalogEntry[] {
  const catalog = snapshotCatalog();

  return listProviders(catalog).map((provider) => {
    const models = catalog[provider.id]?.models ?? [];
    const local = localProviderDef(provider.id);

    return {
      id: provider.id,
      name: provider.name,
      adapter: provider.adapter,
      baseURL: provider.baseURL ?? local?.defaultBaseURL,
      envKey: provider.env[0],
      modelCount: models.length,
      docUrl: catalog[provider.id]?.docUrl ?? local?.docUrl,
      ...(isLocalProvider(provider.id) ? { local: true } : {}),
      models: models.map((model) => ({
        id: model.id,
        name: model.name,
        contextWindow: model.contextWindow,
        reasoning: model.reasoning,
        ...(model.cost
          ? { cost: { input: model.cost.input, output: model.cost.output } }
          : {}),
        releaseDate: model.releaseDate,
        ...(model.lab ? { lab: model.lab } : {}),
        ...(model.capabilities ? { capabilities: model.capabilities } : {}),
      })),
    };
  });
}
