// A small relational fixture for the service-client boundary: predicates select
// actual populated rows, updates affect every match, and maybeSingle enforces
// cardinality. Missing predicates therefore change results or foreign state.
export type FixtureRow = Record<string, unknown>;
export type Query = { table: string; columns: string; predicates: [string, unknown][]; patch?: FixtureRow };

export function predicateDatabase(tables: Record<string, FixtureRow[]>) {
  const queries: Query[] = [];
  const from = (table: string) => {
    if (!(table in tables)) throw new Error(`Unexpected table ${table}`);
    const query: Query = { table, columns: '*', predicates: [] };
    queries.push(query);
    let bounds: [number, number] | undefined;
    let head = false;
    const execute = (single: boolean) => {
      const matched = tables[table]!.filter(row => query.predicates.every(([column, value]) => row[column] === value));
      const rows = bounds ? matched.slice(bounds[0], bounds[1] + 1) : matched;
      if (query.patch) for (const row of rows) Object.assign(row, query.patch);
      const project = (row: FixtureRow) => query.columns === '*' ? { ...row }
        : Object.fromEntries(query.columns.split(',').map(column => column.trim()).map(column => [column, row[column]]));
      if (single && rows.length > 1) return { data: null, error: { code: 'PGRST116' } };
      return { data: head ? null : single ? (rows[0] ? project(rows[0]) : null) : rows.map(project), count: matched.length, error: null };
    };
    const builder = {
      select(columns: string, options?: { head?: boolean; count?: string }) { query.columns = columns; head = options?.head === true; return builder; },
      // Export fixtures arrive in stable order, like their created_at/id ordering.
      order(_column: string, _options?: unknown) { return builder; },
      range(start: number, end: number) { bounds = [start, end]; return builder; },
      eq(column: string, value: unknown) { query.predicates.push([column, value]); return builder; },
      update(patch: FixtureRow) { query.patch = patch; return builder; },
      upsert(row: FixtureRow, options: { onConflict: string }) {
        if (options.onConflict !== 'id') throw new Error('Unexpected conflict target');
        const existing = tables[table]!.find(candidate => candidate.id === row.id);
        if (existing) Object.assign(existing, row); else tables[table]!.push({ ...row });
        query.predicates.push(['id', row.id]);
        return builder;
      },
      async maybeSingle() { return execute(true); },
      then<TResult1 = ReturnType<typeof execute>, TResult2 = never>(
        resolve?: ((value: ReturnType<typeof execute>) => TResult1 | PromiseLike<TResult1>) | null,
        reject?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
      ) { return Promise.resolve(execute(false)).then(resolve, reject); },
    };
    return builder;
  };
  return { db: { from } as never, from, queries };
}
