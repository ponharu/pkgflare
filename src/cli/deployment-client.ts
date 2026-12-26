import { randomUUID } from "node:crypto";
import { writeFile, rm } from "node:fs/promises";
import { join, dirname } from "node:path";
export const d1Binding = "PKGFLARE_DB";
export const r2Binding = "PKGFLARE_BUCKET";

interface D1Binding {
  binding: string;
  database_name: string;
  database_id: string;
  migrations_dir?: string;
}

interface R2Binding {
  binding: string;
  bucket_name: string;
}

export interface DeploymentState {
  $schema: string;
  account_id?: string;
  name: string;
  main: string;
  compatibility_date: string;
  workers_dev: boolean;
  routes?: Array<{ pattern: string; custom_domain: true }>;
  vars: { PKGFLARE_CONFIG: string };
  d1_databases: D1Binding[];
  r2_buckets: R2Binding[];
}

export interface DeploymentClient {
  findD1(name: string): Promise<string | null>;
  findR2(name: string): Promise<boolean>;
  workerExists(name: string): Promise<boolean>;
  createD1(name: string, state: DeploymentState): Promise<string>;
  createR2(name: string, state: DeploymentState): Promise<void>;
  migrate(state: DeploymentState): Promise<void>;
  publish(state: DeploymentState, secretsFile?: string): Promise<string>;
}

export async function withTemporaryJson<T>(
  path: string,
  value: object,
  action: (temporary: string) => Promise<T>,
): Promise<T> {
  const temporary = join(dirname(path), `.pkgflare-${randomUUID()}.json`);
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
    return await action(temporary);
  } finally {
    await rm(temporary, { force: true });
  }
}
