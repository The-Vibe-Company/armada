import {
  type ArchiveDurableAgentResponse,
  type CreateDurableAgentRequest,
  type CreateDurableAgentResponse,
  type DurableAgentOrgQuery,
  type DurableAgentPath,
  durableAgentOperations,
  type EnqueueDurableAgentEventRequest,
  type EnqueueDurableAgentEventResponse,
  type GetDurableAgentResponse,
  type ListDurableAgentsResponse,
  type UpdateDurableAgentAccountsRequest,
  type UpdateDurableAgentImageRequest,
  type UpdateDurableAgentImageResponse,
} from "@armada/core/contract/durable-agents";
import type { RequestOptions } from "./index.ts";
import { jsonPost } from "./request.ts";

export function durableAgentClient(
  request: <T>(path: string, init: RequestInit, readOnly: boolean, options?: RequestOptions) => Promise<T>,
) {
  function call<T>(
    { route, readOnly }: { route: { method: string; path: string }; readOnly: boolean },
    { id, org }: DurableAgentOrgQuery & Partial<DurableAgentPath>,
    options?: RequestOptions,
    body?: unknown,
  ) {
    let path = route.path;
    if (path.includes("{id}")) {
      const parsed = durableAgentOperations.get.input.path.id.safeParse(id);
      if (!parsed.success) throw new TypeError("Invalid durable agent ID.");
      path = path.replace("{id}", parsed.data);
    }
    if (org !== undefined) path += `?${new URLSearchParams({ org })}`;
    return request<T>(path, body === undefined ? { method: route.method } : jsonPost(body), readOnly, options);
  }

  return {
    async create({ org, ...body }: CreateDurableAgentRequest & DurableAgentOrgQuery, options?: RequestOptions) {
      return call<CreateDurableAgentResponse>(durableAgentOperations.create, { org }, options, body);
    },
    async list(input: DurableAgentOrgQuery = {}, options?: RequestOptions) {
      return call<ListDurableAgentsResponse>(durableAgentOperations.list, input, options);
    },
    async get(input: DurableAgentPath & DurableAgentOrgQuery, options?: RequestOptions) {
      return call<GetDurableAgentResponse>(durableAgentOperations.get, input, options);
    },
    async updateAccounts(
      { id, org, ...body }: DurableAgentPath & DurableAgentOrgQuery & UpdateDurableAgentAccountsRequest,
      options?: RequestOptions,
    ) {
      return call<GetDurableAgentResponse>(durableAgentOperations.updateAccounts, { id, org }, options, body);
    },
    async updateImage(
      { id, org, ...body }: DurableAgentPath & DurableAgentOrgQuery & UpdateDurableAgentImageRequest,
      options?: RequestOptions,
    ) {
      return call<UpdateDurableAgentImageResponse>(durableAgentOperations.updateImage, { id, org }, options, body);
    },
    async send(
      { id, org, ...body }: DurableAgentPath & DurableAgentOrgQuery & EnqueueDurableAgentEventRequest,
      options?: RequestOptions,
    ) {
      return call<EnqueueDurableAgentEventResponse>(durableAgentOperations.enqueueEvent, { id, org }, options, body);
    },
    async archive(input: DurableAgentPath & DurableAgentOrgQuery, options?: RequestOptions) {
      return call<ArchiveDurableAgentResponse>(durableAgentOperations.archive, input, options);
    },
  };
}
