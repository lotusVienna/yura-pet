declare module "sql.js/dist/sql-asm.js" {
  export interface SqlJsStatic {
    Database: new (data?: Uint8Array) => {
      run(sql: string, params?: unknown[]): void;
      exec(sql: string): Array<{ columns: string[]; values: unknown[][] }>;
      prepare(sql: string): { bind(params?: unknown[]): boolean; step(): boolean; get(): unknown[]; free(): void };
      export(): Uint8Array;
      close(): void;
      getRowsModified(): number;
    };
  }
  export default function initSqlJs(): Promise<SqlJsStatic>;
}
