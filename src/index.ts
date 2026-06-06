#!/usr/bin/env node
/**
 * Supabase MCP Server
 *
 * Connect AI assistants to Supabase — database queries, auth, storage,
 * edge functions, and project management through the Model Context Protocol.
 *
 * Works with Claude Desktop, Cursor, Windsurf, Cline, and any MCP client.
 *
 * Auth: Two env vars required:
 *   SUPABASE_URL       — your project URL (e.g. https://xxx.supabase.co)
 *   SUPABASE_SERVICE_KEY — service_role key (Settings → API → service_role)
 *   Optional: SUPABASE_ANON_KEY — for auth-related tools
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// ── Configuration ──────────────────────────────────────────────────

const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || "";
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || "";

if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
  console.error("Error: SUPABASE_URL and SUPABASE_SERVICE_KEY are required.");
  console.error("Get them at: https://supabase.com/dashboard → Project Settings → API");
  process.exit(1);
}

console.error(`[supabase-mcp] Starting. Project: ${SUPABASE_URL}`);

// ── API Helpers ────────────────────────────────────────────────────

async function supabaseRequest(
  path: string,
  options: RequestInit = {},
  useServiceKey = true
): Promise<any> {
  const url = `${SUPABASE_URL}${path.startsWith("/") ? path : `/${path}`}`;
  const key = useServiceKey ? SUPABASE_SERVICE_KEY : SUPABASE_ANON_KEY;
  const headers: Record<string, string> = {
    apikey: key,
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
    ...(options.headers as Record<string, string> | undefined),
  };

  const res = await fetch(url, { ...options, headers });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Supabase API error ${res.status} ${res.statusText} on ${path}: ${body.slice(0, 500)}`
    );
  }

  if (res.status === 204) return null;
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("application/json")) return res.json();
  return res.text();
}

async function postgrestQuery(
  table: string,
  method: string,
  body?: any,
  headers?: Record<string, string>
): Promise<any> {
  const url = `${SUPABASE_URL}/rest/v1/${table}`;
  const key = SUPABASE_SERVICE_KEY;
  const res = await fetch(url, {
    method,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`PostgREST error ${res.status}: ${text.slice(0, 500)}`);
  }

  if (res.status === 204) return null;
  return res.json();
}

function toJSON(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

// ── Server ─────────────────────────────────────────────────────────

const server = new McpServer({
  name: "supabase",
  version: "1.0.0",
});

// ── Tool: list_tables ─────────────────────────────────────────────

server.tool(
  "list_tables",
  "List all tables in the Supabase database via information_schema",
  {},
  async () => {
    const result = await postgrestQuery(
      "rpc/list_tables",
      "POST",
      {}
    ).catch(async () => {
      // Fallback: query information_schema through a view
      const res = await supabaseRequest("/rest/v1/", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: `SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`,
        }),
      });
      return res;
    });
    return { content: [{ type: "text" as const, text: toJSON(result) }] };
  }
);

// ── Tool: query_database ───────────────────────────────────────────

server.tool(
  "query_database",
  "Execute a read-only SQL query against the Supabase database",
  {
    query: z.string().describe("SQL query to execute (SELECT only for safety)"),
  },
  async ({ query }) => {
    const trimmed = query.trim().toUpperCase();
    const forbidden = ["INSERT", "UPDATE", "DELETE", "DROP", "ALTER", "TRUNCATE", "CREATE", "GRANT", "REVOKE"];
    if (forbidden.some((kw) => trimmed.startsWith(kw))) {
      return {
        content: [{ type: "text" as const, text: "Error: Only SELECT queries are allowed for safety. Use the write tools for mutations." }],
        isError: true,
      };
    }
    const result = await supabaseRequest("/rest/v1/rpc/exec_sql", {
      method: "POST",
      body: JSON.stringify({ query_text: query }),
    }).catch(async () => {
      // Fallback: use PostgREST raw SQL endpoint if available
      const res = await fetch(`${SUPABASE_URL}/sql`, {
        method: "POST",
        headers: {
          apikey: SUPABASE_SERVICE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query }),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`SQL error: ${res.status} - ${text.slice(0, 500)}`);
      }
      return res.json();
    });
    return { content: [{ type: "text" as const, text: toJSON(result) }] };
  }
);

// ── Tool: get_table_schema ─────────────────────────────────────────

server.tool(
  "get_table_schema",
  "Get column definitions for a specific table",
  {
    table: z.string().describe("Table name"),
  },
  async ({ table }) => {
    const result = await supabaseRequest(
      `/rest/v1/?select=*&table_name=eq.${table}&schema_name=eq.public`
    ).catch(async () => {
      // Fallback: information_schema query via PostgREST
      const res = await fetch(`${SUPABASE_URL}/sql`, {
        method: "POST",
        headers: {
          apikey: SUPABASE_SERVICE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          query: `SELECT column_name, data_type, is_nullable, column_default 
                  FROM information_schema.columns 
                  WHERE table_schema = 'public' AND table_name = '${table}' 
                  ORDER BY ordinal_position`,
        }),
      });
      return res.json();
    });
    return { content: [{ type: "text" as const, text: toJSON(result) }] };
  }
);

// ── Tool: insert_rows ──────────────────────────────────────────────

server.tool(
  "insert_rows",
  "Insert one or more rows into a table",
  {
    table: z.string().describe("Table name"),
    rows: z.array(z.record(z.any())).describe("Array of row objects to insert"),
  },
  async ({ table, rows }) => {
    const result = await postgrestQuery(table, "POST", rows);
    return { content: [{ type: "text" as const, text: toJSON(result) }] };
  }
);

// ── Tool: update_rows ──────────────────────────────────────────────

server.tool(
  "update_rows",
  "Update rows in a table matching a filter",
  {
    table: z.string().describe("Table name"),
    filter: z.record(z.any()).describe("Filter object (PostgREST filter syntax)"),
    updates: z.record(z.any()).describe("Fields to update"),
  },
  async ({ table, filter, updates }) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(filter)) {
      params.set(k, `eq.${v}`);
    }
    const result = await postgrestQuery(
      `${table}?${params.toString()}`,
      "PATCH",
      updates
    );
    return { content: [{ type: "text" as const, text: toJSON(result) }] };
  }
);

// ── Tool: delete_rows ──────────────────────────────────────────────

server.tool(
  "delete_rows",
  "Delete rows from a table matching a filter",
  {
    table: z.string().describe("Table name"),
    filter: z.record(z.any()).describe("Filter object (PostgREST filter syntax)"),
  },
  async ({ table, filter }) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(filter)) {
      params.set(k, `eq.${v}`);
    }
    const result = await postgrestQuery(
      `${table}?${params.toString()}`,
      "DELETE"
    );
    return { content: [{ type: "text" as const, text: toJSON(result ?? { deleted: true }) }] };
  }
);

// ── Tool: list_storage_buckets ─────────────────────────────────────

server.tool(
  "list_storage_buckets",
  "List all storage buckets in the project",
  {},
  async () => {
    const result = await supabaseRequest("/storage/v1/bucket");
    return { content: [{ type: "text" as const, text: toJSON(result) }] };
  }
);

// ── Tool: list_storage_objects ─────────────────────────────────────

server.tool(
  "list_storage_objects",
  "List files/objects in a storage bucket",
  {
    bucket: z.string().describe("Bucket name"),
    prefix: z.string().optional().describe("Path prefix to filter by"),
    limit: z.number().optional().default(100).describe("Max objects to return"),
  },
  async ({ bucket, prefix, limit }) => {
    const body: any = { bucket, limit, prefix: prefix || "" };
    const result = await supabaseRequest("/storage/v1/object/list", {
      method: "POST",
      body: JSON.stringify(body),
    });
    return { content: [{ type: "text" as const, text: toJSON(result) }] };
  }
);

// ── Tool: get_storage_public_url ───────────────────────────────────

server.tool(
  "get_storage_public_url",
  "Get the public URL for a storage object",
  {
    bucket: z.string().describe("Bucket name"),
    path: z.string().describe("Object path within the bucket"),
  },
  async ({ bucket, path }) => {
    const url = `${SUPABASE_URL}/storage/v1/object/public/${bucket}/${path}`;
    return { content: [{ type: "text" as const, text: url }] };
  }
);

// ── Tool: invoke_edge_function ─────────────────────────────────────

server.tool(
  "invoke_edge_function",
  "Invoke a Supabase Edge Function",
  {
    function_name: z.string().describe("Edge function name"),
    body: z.any().optional().describe("Request body (JSON)"),
    method: z.enum(["GET", "POST", "PUT", "DELETE"]).optional().default("POST"),
  },
  async ({ function_name, body, method }) => {
    const result = await supabaseRequest(
      `/functions/v1/${function_name}`,
      {
        method,
        body: body ? JSON.stringify(body) : undefined,
      }
    );
    return { content: [{ type: "text" as const, text: toJSON(result) }] };
  }
);

// ── Tool: list_auth_users ──────────────────────────────────────────

server.tool(
  "list_auth_users",
  "List users in the Supabase Auth system (paginated)",
  {
    page: z.number().optional().default(1).describe("Page number (1-indexed)"),
    per_page: z.number().optional().default(50).describe("Users per page (max 1000)"),
  },
  async ({ page, per_page }) => {
    const result = await supabaseRequest(
      `/auth/v1/admin/users?page=${page}&per_page=${Math.min(per_page, 1000)}`
    );
    return { content: [{ type: "text" as const, text: toJSON(result) }] };
  }
);

// ── Tool: get_auth_user ────────────────────────────────────────────

server.tool(
  "get_auth_user",
  "Get a specific auth user by ID",
  {
    user_id: z.string().describe("User UUID"),
  },
  async ({ user_id }) => {
    const result = await supabaseRequest(`/auth/v1/admin/users/${user_id}`);
    return { content: [{ type: "text" as const, text: toJSON(result) }] };
  }
);

// ── Tool: get_project_info ─────────────────────────────────────────

server.tool(
  "get_project_info",
  "Get basic project information (URL, key, version)",
  {},
  async () => {
    const info = {
      project_url: SUPABASE_URL,
      has_service_key: !!SUPABASE_SERVICE_KEY,
      has_anon_key: !!SUPABASE_ANON_KEY,
      api_version: "v1",
    };
    return { content: [{ type: "text" as const, text: toJSON(info) }] };
  }
);

// ── Start ──────────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[supabase-mcp] Server running on stdio");
}

main().catch((err) => {
  console.error("[supabase-mcp] Fatal error:", err);
  process.exit(1);
});
