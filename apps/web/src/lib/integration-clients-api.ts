import { apiRequest } from "@/lib/auth-api";

export interface IntegrationClientSummary {
  id: string;
  name: string;
  keyPrefix: string;
  webhookUrl: string | null;
  webhookSecretConfigured: boolean;
  active: boolean;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export type CreatedIntegrationClient = IntegrationClientSummary & {
  key: string;
  webhookSecret: string;
};

export type RotatedWebhookSecret = IntegrationClientSummary & { webhookSecret: string };

export const integrationClientsApi = {
  list() {
    return apiRequest<IntegrationClientSummary[]>("/integration-clients");
  },
  create(input: { name: string; webhookUrl?: string }) {
    return apiRequest<CreatedIntegrationClient>("/integration-clients", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },
  update(id: string, input: { name?: string; webhookUrl?: string | null }) {
    return apiRequest<IntegrationClientSummary>(`/integration-clients/${id}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    });
  },
  revoke(id: string) {
    return apiRequest<IntegrationClientSummary>(`/integration-clients/${id}/revoke`, {
      method: "POST",
    });
  },
  rotateWebhookSecret(id: string) {
    return apiRequest<RotatedWebhookSecret>(`/integration-clients/${id}/webhook-secret/rotate`, {
      method: "POST",
    });
  },
};
