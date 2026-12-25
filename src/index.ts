#!/usr/bin/env node

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { readFileSync } from 'node:fs';

/** Version from package.json, which npm always ships next to dist/. */
const VERSION: string = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const REQUEST_TIMEOUT_MS = 45_000;

const CONFIG = {
  "name": "mcp-opendatasoft-universal",
  "prefix": "opendatasoft_universal",
  "description": "Universal MCP server for querying any OpenDataSoft Explore v2.1 portal.",
  "sources": [
    {
      "title": "OpenDataSoft Explore API v2.1",
      "url": "https://help.opendatasoft.com/apis/ods-explore-v2/"
    },
    {
      "title": "data.regionreunion.com example portal",
      "url": "https://data.regionreunion.com/"
    },
    {
      "title": "data.education.gouv.fr example portal",
      "url": "https://data.education.gouv.fr/"
    },
    {
      "title": "ODRE example portal",
      "url": "https://odre.opendatasoft.com/"
    }
  ]
} as const;

interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

function jsonResult(data: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

function errorResult(message: string): ToolResult {
  const data = { error: message };
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
    isError: true,
  };
}

function textFromHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** Quotes a text for an Opendatasoft query: the API refuses a doubled quote and wants a backslash. */
function quote(value: string): string {
  return `'${value.replace(/[\\']/g, '\\$&')}'`;
}

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      Accept: 'application/json,*/*',
      'User-Agent': `${CONFIG.name}/${VERSION} (+https://github.com/Hug0x0/${CONFIG.name})`,
    },
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} while fetching ${url}`);
  }
  const body = await response.text();
  try {
    return JSON.parse(body) as T;
  } catch {
    // Some providers answer 200 with an HTML page during maintenance.
    throw new Error(`${new URL(url).hostname} did not return JSON; the service may be under maintenance. Try again later.`);
  }
}

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      Accept: 'text/html,text/plain,application/xml,*/*',
      'User-Agent': `${CONFIG.name}/${VERSION} (+https://github.com/Hug0x0/${CONFIG.name})`,
    },
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} while fetching ${url}`);
  }
  return response.text();
}

function dataGouvDatasetSummary(dataset: Record<string, unknown>) {
  return {
    id: dataset.id,
    slug: dataset.slug,
    title: dataset.title,
    page: dataset.page,
    organization: dataset.organization && typeof dataset.organization === 'object'
      ? (dataset.organization as Record<string, unknown>).name
      : undefined,
    resources_count: Array.isArray(dataset.resources) ? dataset.resources.length : undefined,
  };
}

async function searchDataGouv(query: string, pageSize: number) {
  const url = new URL('https://www.data.gouv.fr/api/1/datasets/');
  url.searchParams.set('q', query);
  url.searchParams.set('page_size', String(pageSize));
  const data = await fetchJson<{ data?: Array<Record<string, unknown>>; total?: number }>(url.toString());
  return {
    query,
    total: data.total,
    datasets: (data.data ?? []).map(dataGouvDatasetSummary),
  };
}

function normalizePortalUrl(portalUrl: string): string {
  return portalUrl.replace(/\/$/, '');
}

async function odsRecords(portalUrl: string, dataset: string, params: Record<string, string | number | undefined>) {
  const url = new URL(`${normalizePortalUrl(portalUrl)}/api/explore/v2.1/catalog/datasets/${encodeURIComponent(dataset)}/records`);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
  }
  return fetchJson<Record<string, unknown>>(url.toString());
}

/** Explore v2.1 has no aggregates endpoint any more: /records groups and aggregates. */
async function odsAggregates(portalUrl: string, dataset: string, params: Record<string, string | number | undefined>) {
  // Without grouping the provider repeats the single aggregate row up to the limit.
  return odsRecords(portalUrl, dataset, params.group_by ? params : { ...params, limit: 1 });
}

const server = new McpServer({ name: CONFIG.name, version: VERSION });

server.tool(
  `${CONFIG.prefix}_get_sources`,
  'List curated sources used by this MCP.',
  {},
  async () => jsonResult({ server: CONFIG.name, description: CONFIG.description, sources: CONFIG.sources })
);

server.tool(
  `${CONFIG.prefix}_fetch_source_excerpt`,
  'Fetch a short text excerpt from a curated source by index or title keyword.',
  {
    source_key: z.string().describe('Source index, title keyword, or URL fragment.'),
    max_chars: z.number().int().min(200).max(4000).default(1200),
  },
  async ({ source_key, max_chars }) => {
    const normalized = source_key.toLowerCase();
    const source = CONFIG.sources.find((item, index) =>
      String(index + 1) === normalized ||
      item.title.toLowerCase().includes(normalized) ||
      item.url.toLowerCase().includes(normalized)
    );
    if (!source) return errorResult(`Unknown source: ${source_key}`);
    try {
      const text = await fetchText(source.url);
      return jsonResult({ source, excerpt: textFromHtml(text).slice(0, max_chars) });
    } catch (error) {
      return errorResult(error instanceof Error ? error.message : 'Failed to fetch source excerpt');
    }
  }
);


server.tool('opendatasoft_universal_search_catalog', 'Search any OpenDataSoft Explore v2.1 catalog.', {
  portal_url: z.string().url().describe('Portal base URL, e.g. https://data.education.gouv.fr'),
  query: z.string().describe('Search query.'),
  limit: z.number().int().min(1).max(100).default(10),
}, async ({ portal_url, query, limit }) => {
  try {
    const url = new URL(`${normalizePortalUrl(portal_url)}/api/explore/v2.1/catalog/datasets`);
    url.searchParams.set('where', `search(${quote(query)})`);
    url.searchParams.set('limit', String(limit));
    return jsonResult({ portal_url, query, result: await fetchJson<Record<string, unknown>>(url.toString()) });
  } catch (error) { return errorResult(error instanceof Error ? error.message : 'Failed to search OpenDataSoft catalog'); }
});

server.tool('opendatasoft_universal_inspect_dataset', 'Inspect one dataset schema on any OpenDataSoft Explore v2.1 portal.', {
  portal_url: z.string().url(),
  dataset: z.string(),
}, async ({ portal_url, dataset }) => {
  try {
    const url = new URL(`${normalizePortalUrl(portal_url)}/api/explore/v2.1/catalog/datasets`);
    url.searchParams.set('where', `dataset_id = ${quote(dataset)}`);
    url.searchParams.set('limit', '1');
    return jsonResult({ portal_url, dataset, result: await fetchJson<Record<string, unknown>>(url.toString()) });
  } catch (error) { return errorResult(error instanceof Error ? error.message : 'Failed to inspect dataset'); }
});

server.tool('opendatasoft_universal_query_records', 'Query records from any OpenDataSoft Explore v2.1 dataset.', {
  portal_url: z.string().url(),
  dataset: z.string(),
  where: z.string().optional(),
  select: z.string().optional(),
  order_by: z.string().optional(),
  limit: z.number().int().min(1).max(100).default(10),
}, async ({ portal_url, dataset, where, select, order_by, limit }) => {
  try { return jsonResult({ portal_url, dataset, result: await odsRecords(portal_url, dataset, { where, select, order_by, limit }) }); }
  catch (error) { return errorResult(error instanceof Error ? error.message : 'Failed to query records'); }
});

server.tool('opendatasoft_universal_aggregate_records', 'Run an OpenDataSoft Explore v2.1 aggregate query on any dataset.', {
  portal_url: z.string().url(),
  dataset: z.string(),
  select: z.string().describe('Aggregate select expression, e.g. "count(*)", "sum(population)", "avg(value)".'),
  where: z.string().optional(),
  group_by: z.string().optional(),
  order_by: z.string().optional(),
  limit: z.number().int().min(1).max(100).default(10),
}, async ({ portal_url, dataset, select, where, group_by, order_by, limit }) => {
  try {
    return jsonResult({
      portal_url,
      dataset,
      result: await odsAggregates(portal_url, dataset, { select, where, group_by, order_by, limit }),
    });
  } catch (error) {
    return errorResult(error instanceof Error ? error.message : 'Failed to aggregate records');
  }
});

server.tool('opendatasoft_universal_health_check', 'Check whether an OpenDataSoft portal and optional dataset are reachable through Explore v2.1.', {
  portal_url: z.string().url(),
  dataset: z.string().optional().describe('Optional dataset id to test with a one-record query.'),
}, async ({ portal_url, dataset }) => {
  try {
    const catalogUrl = new URL(`${normalizePortalUrl(portal_url)}/api/explore/v2.1/catalog/datasets`);
    catalogUrl.searchParams.set('limit', '1');
    const catalog = await fetchJson<Record<string, unknown>>(catalogUrl.toString());
    const datasetProbe = dataset
      ? await odsRecords(portal_url, dataset, { limit: 1 })
      : undefined;

    return jsonResult({
      portal_url,
      portal_ok: true,
      catalog_sample: catalog,
      dataset: dataset ?? null,
      dataset_ok: dataset ? true : null,
      dataset_sample: datasetProbe,
    });
  } catch (error) {
    return errorResult(error instanceof Error ? error.message : 'OpenDataSoft health check failed');
  }
});

server.tool('opendatasoft_universal_check_schema', 'Compare expected field names against the current OpenDataSoft dataset schema.', {
  portal_url: z.string().url(),
  dataset: z.string(),
  expected_fields: z.array(z.string()).min(1).describe('Field names expected by your integration.'),
}, async ({ portal_url, dataset, expected_fields }) => {
  try {
    const url = new URL(`${normalizePortalUrl(portal_url)}/api/explore/v2.1/catalog/datasets`);
    url.searchParams.set('where', `dataset_id = ${quote(dataset)}`);
    url.searchParams.set('limit', '1');
    const metadata = await fetchJson<{ results?: Array<{ fields?: Array<{ name?: string; type?: string; label?: string }> }> }>(url.toString());
    const fields = metadata.results?.[0]?.fields ?? [];
    const currentFields = fields.map((field) => field.name).filter((field): field is string => Boolean(field));
    const missing = expected_fields.filter((field) => !currentFields.includes(field));
    const unexpected = currentFields.filter((field) => !expected_fields.includes(field));

    return jsonResult({
      portal_url,
      dataset,
      ok: missing.length === 0,
      expected_fields,
      current_fields: currentFields,
      missing_fields: missing,
      unexpected_fields: unexpected,
      field_details: fields,
    });
  } catch (error) {
    return errorResult(error instanceof Error ? error.message : 'Failed to check schema');
  }
});


async function main(): Promise<void> {
  await server.connect(new StdioServerTransport());
  console.error(`${CONFIG.name} running on stdio`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
