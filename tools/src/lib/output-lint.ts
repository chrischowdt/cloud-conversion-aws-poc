/**
 * output-lint — refuse to publish DQL shapes we have PROVEN return nothing.
 *
 * WHY THIS EXISTS. The rewriter was correct on both dashboards in the 2026-09-18
 * conversion experiment; the breakage arrived afterwards, from edits made during
 * review. Two of the three published dashboards carrying a proven-empty pattern
 * were approved by a human and promoted, because the tiles render without error
 * — an empty chart looks exactly like a quiet one.
 *
 * So this is not a second rewriter. It is a gate over whatever content is about
 * to be published, whoever wrote it. Every rule below cites the measurement that
 * justifies it, because a lint that cannot say WHY gets overridden.
 *
 * Kept pure (no fetch, no fs) so promote, a scan, or an App can all run it.
 */

export type LintSeverity = 'blocking' | 'advisory';

export interface LintRule {
  id: string;
  severity: LintSeverity;
  /** What is wrong, and the measurement that proves it. */
  message: string;
  /** Matches the offending text in a single query. */
  test: (query: string) => boolean;
  /** The form that does work, when there is one. */
  fix?: string;
}

/** Strip `//` reference comments — we lint what RUNS, not the annotation. */
export function liveQuery(q: string): string {
  return (
    q
      .split(/\r?\n/)
      .filter((l) => !/^\s*\/\//.test(l))
      .join('\n')
      // Also drop /* … */ blocks: reviewers park an old version of a query in
      // one, and flagging code the engine never runs trains people to ignore
      // the lint. An unclosed /* runs to the end: DQL accepts it (ARL Volare
      // tile 23 on Prod runs with one and returns classic's 158 rows).
      .replace(/\/\*[\s\S]*?(?:\*\/|$)/g, '')
  );
}

export const LINT_RULES: LintRule[] = [
  {
    id: 'classic-entity-id-vs-smartscape-dim',
    severity: 'blocking',
    message:
      'Compares a Smartscape dimension to a CLASSIC entity id literal ("CUSTOM_DEVICE-…", "HOST-…"). ' +
      'Smartscape ids are a different id space ("AWS_OPENSEARCH_DOMAIN-…"), so the comparison can never ' +
      'match — the filter parses, runs, and returns nothing. Measured on two OpenSearch detectors pinned ' +
      'to one resource: classic query 1 record, rewritten query 0. No warning accompanied it, because the ' +
      'dimension had been converted but the literal beside it had not.',
    fix:
      'Resolve the classic id to the resource it named (its entity name), then filter on the Smartscape ' +
      'node by name or by its Smartscape id: getNodeName(dt.smartscape.<type>) == "<name>".',
    test: (q) => {
      // The classic literal: UPPER_TYPE-<16 hex>, and NOT an AWS_* Smartscape id.
      const ID = '"(?!AWS_)[A-Z][A-Z0-9_:]*-[0-9A-F]{16}"';
      const DIM = '`?dt\\.smartscape\\.[a-z0-9_]+`?';
      return (
        // dim == "ID" / != "ID", optionally inside toString(...)
        new RegExp(`(?:toString\\(\\s*)?${DIM}\\s*\\)?\\s*[!=]=\\s*${ID}`).test(q) ||
        // in(dim, "ID", …) / in(dim, array("ID", …)) / in(dim, { "ID", … }) — the
        // brace form slipped through: EAI DocDB IndexBufferCacheHitRatio staged
        // as soft while returning nothing (alert batch 21 prepare, 2026-10-27).
        new RegExp(`\\bin\\(\\s*(?:toString\\(\\s*)?${DIM}\\s*\\)?\\s*,\\s*(?:array\\(\\s*|\\{\\s*)?${ID}`).test(q) ||
        // matchesValue(dim, "ID") / matchesValue(dim, { "ID", … }) — 20 of 999 lower
        // alerts pin this way; four ARL OpenSearch reviews (batch-05) found them empty.
        new RegExp(`\\bmatchesValue\\(\\s*${DIM}\\s*,\\s*\\{?\\s*${ID}`).test(q)
      );
    },
  },
  {
    id: 'management-zone-on-node',
    severity: 'blocking',
    message:
      'Reads `managementZones` from a Smartscape node. The new AWS nodes have no management zones ' +
      '(nic55601: 0 of 14,990 EC2 nodes), so the filter matches nothing. Four CPN alerts in review ' +
      'batches 06–07 returned 0 rows this way.',
    fix:
      'Use the zone\'s AWS tag rules instead — run `cct discover-management-zones` so the rewriter can ' +
      'translate it, or write the tag filter by hand (e.g. `aws.tags.applicationci` == "cpn").',
    test: (q) => /getNodeField\(\s*`?dt\.smartscape\.[a-z0-9_]+`?\s*,\s*"managementZones"\s*\)/.test(q),
  },
  {
    id: 'tag-record-in-string-comparison',
    severity: 'blocking',
    message:
      'Passes the `tags:aws` RECORD to a string function, or matches it against a classic ' +
      '"Key:value" literal. Classic tags were text, so `contains(lower(tags), "applicationci:bbt")` ' +
      'worked; the record stringifies to JSON ("ApplicationCI":"bbt"), so the literal never appears ' +
      'and lower() of a record is not a string. Measured on cloud.aws.sns.NumberOfNotificationsFailed: ' +
      'this form 0 of 343 series, the key read 4.',
    fix:
      'Read the key: tags[ApplicationCI] == "bbt". Case folding on the KEY is not needed — ' +
      '6,584 of the 6,584 SNS topics carrying any casing of the tag use ApplicationCI. If you do want ' +
      'it case-free, the enriched metric dimension aws.tags.applicationci is already lowercased.',
    test: (q) => {
      // A classic "Key:value" literal tested against the record, bare or wrapped.
      // The value must be colon-free so ARN substring matches stay out of scope.
      const keyValueMatch = (src: string) =>
        new RegExp(
          `\\b(?:contains|matchesPhrase|matchesValue|startsWith|endsWith)\\(\\s*(?:(?:lower|upper|toString)\\(\\s*)?${src}\\s*\\)?\\s*,\\s*"\\*?(?:\\[AWS\\])?[^":]+:[^":]*"`
        ).test(q);
      // The record read inline: `matchesValue(getNodeField(x, "tags:aws"), "*[AWS]ApplicationCI:elt*")`
      // (CBS and ELT API Gateway alerts: tagged series exist, this form finds none).
      if (keyValueMatch(String.raw`getNodeField\([^()]*,\s*"tags:aws"\s*\)`)) return true;
      const vars = new Set<string>();
      for (const m of q.matchAll(/\b(\w+)\s*=\s*getNodeField\([^,]+,\s*"tags:aws"\s*\)/g)) vars.add(m[1]!);
      for (const v of vars) {
        // lower()/upper() applied to the record itself (not to a key read).
        if (new RegExp(`\\b(?:lower|upper)\\(\\s*${v}\\s*\\)`).test(q)) return true;
        if (keyValueMatch(v)) return true;
      }
      return false;
    },
  },
  {
    id: 'tags-record-treated-as-array',
    severity: 'blocking',
    message:
      'Treats the Smartscape `tags:aws` RECORD as the classic tag ARRAY. Classic ' +
      'entityAttr(x,"tags") returns a list of "Key:value" strings, so queries expand it, arraySort it, ' +
      'or parse it; the new field is a record whose toString() is JSON ({"ApplicationCI":"bbt"}), so ' +
      'those all yield nothing without erroring. Measured on a real corpus query (nic55601 Lambda ' +
      'invocations by applicationci): classic 270 records, this form 0. `expand` of the record ' +
      'returns a single null row.',
    fix: 'Read the record by key instead: tags[ApplicationCI] — no expand/arraySort/parse needed.',
    test: (q) => {
      // smartscapeNodes on an AWS type reads the record directly as `tags`. The
      // EA Infra Dashboard's ApplicationCI variable (`expand appci = tags`, then
      // splitString) was published this way and offered 0 values where the
      // classic one offered 445 (nic55601, 2026-10-27).
      // `parse toString(tags), "LD 'env:' …"`: the JSON has `"env":"dev"`, never
      // `env:dev`, so the field stays null (EVD Lambda Errors, alert batch-15:
      // classic 3 series, this form 0).
      const parsesKeys = (v: string) =>
        new RegExp(`\\|\\s*parse\\s+(?:(?:lower|upper)\\(\\s*)?toString\\(\\s*${v}\\s*\\)\\s*\\)?\\s*,\\s*"[^"]*:'`).test(q);
      // `iCollectArray(if(matchesValue(tags[], "*[AWS]Env*"), …))`: iterating the
      // record yields no "Key:value" strings (Kong Gateway, alert batch-18: the
      // reviewer's key reads populated 270 of 270 series, this form none).
      const iterates = (v: string) => new RegExp(`\\biCollectArray\\([^|]*\\b${v}\\[\\]`).test(q);
      if (/\bsmartscapeNodes\s+"?AWS_/.test(q)) {
        if (/\|\s*expand\s+(?:\w+\s*=\s*)?tags\b(?!\s*\[)/.test(q)) return true;
        if (/\barraySort\(\s*tags\s*\)/.test(q)) return true;
        if (parsesKeys('tags') || iterates('tags')) return true;
      }
      const vars = new Set<string>();
      for (const m of q.matchAll(/\b(\w+)\s*=\s*getNodeField\([^,]+,\s*"tags:aws"\s*\)/g)) vars.add(m[1]!);
      if (vars.size === 0) return false;
      for (const v of vars) {
        if (new RegExp(`\\|\\s*expand\\s+${v}\\b`).test(q)) return true;
        if (new RegExp(`\\barraySort\\(\\s*${v}\\s*\\)`).test(q)) return true;
        if (parsesKeys(v) || iterates(v)) return true;
      }
      return false;
    },
  },
  {
    id: 'custom-properties-on-node',
    severity: 'blocking',
    message:
      'Reads customProperties off a new AWS node. Classic custom devices carried them (REGION_NAME and ' +
      'others); the Smartscape nodes do not: 0 of 48,488 ECS, Lambda and ELBv2 nodes on nic55601 ' +
      '(2026-10-28). The read is null, so a filter on it drops every row without erroring.',
    fix: 'Region is the aws.region field on every AWS node; other properties need a field from the new node.',
    test: (q) => {
      const read = (src: string) => new RegExp(`(?:${src})\\s*\\[|toString\\(\\s*(?:${src})\\s*\\)`).test(q);
      const gnf = String.raw`getNodeField\([^()]*,\s*"customProperties"\s*\)`;
      if (read(gnf)) return true;
      for (const m of q.matchAll(/\b([A-Za-z_]\w*)\s*=\s*getNodeField\([^()]*,\s*"customProperties"\s*\)/g)) {
        if (read(String.raw`\b${m[1]!}\b`)) return true;
      }
      return /^\s*smartscapeNodes\s+"?AWS_/.test(q) && read(String.raw`\bcustomProperties\b`);
    },
  },
  {
    id: 'service-tags-null',
    severity: 'blocking',
    message:
      'Reads an AWS tag field off a Smartscape SERVICE node. Verified on nic55601: 0 of 24,426 ' +
      'SERVICE nodes have a non-null `tags:aws`, so this can never match. The pattern is correct ' +
      'for AWS resources and was copied onto a service.',
    fix: 'in("<key>:<value>", entityAttr(dt.entity.service, "tags"))  — verified at exact parity (150 = 150)',
    test: (q) => /getNodeField\(\s*dt\.smartscape\.service\s*,\s*"tags(:aws)?"\s*\)/.test(q),
  },
  {
    id: 'classic-selector-smartscape-dim',
    severity: 'blocking',
    message:
      'Passes a Smartscape dimension to classicEntitySelector(). The selector resolves classic ' +
      'entity ids, so the two never intersect — verified live: 0 rows where the all-classic form ' +
      'returned data. This is the shape a partial conversion produces.',
    fix: 'Either keep the whole predicate classic, or convert it fully (entityAttr/entityName on the classic dim).',
    test: (q) => /in\(\s*`?dt\.smartscape\.[\w:]+`?\s*,\s*classicEntitySelector\(/.test(q),
  },
  {
    id: 'classic-relationship-smartscape-dim',
    severity: 'blocking',
    message:
      'A relationship projection mixing the two models. On a classic `fetch` it is fatal — verified ' +
      'live: DQL 400 FIELD_DOES_NOT_EXIST. On a `smartscapeNodes` query it parses but the field is ' +
      'always null: can_access[dt.smartscape.…] and references[can_access.…] both returned 0 non-null ' +
      'across all 996 AWS_ACCOUNT nodes.',
    fix: 'Collapse the chain to the resource node’s own field (e.g. aws.account.id), or keep it classic.',
    test: (q) =>
      /\b(accessible_by|belongs_to|runs|instance_of|clustered_by|can_access)\s*\[\s*`?dt\.smartscape\./.test(q),
  },
  {
    id: 'record-passed-to-string-function',
    severity: 'blocking',
    message:
      'A string function is given `tags` from a Smartscape node. The column exists but is a RECORD, ' +
      'so the call returns no rows without erroring. Measured on AWS_ECS_CLUSTER: classic 6 rows, ' +
      'unwrapped 0, toString(tags) 12.',
    fix: 'Wrap it: toString(tags)',
    test: (q) =>
      /\bsmartscapeNodes\b/.test(q) &&
      /\b(matchesPhrase|matchesValue|contains|startsWith|endsWith)\(\s*tags\s*[,)]/.test(q),
  },
  {
    id: 'emr-ec2-namespace',
    severity: 'blocking',
    message:
      'Uses the `cloud.aws.emr_ec2.*` namespace. Verified on nic55601: 0 series, while the same ' +
      'metric under `cloud.aws.elasticmapreduce.*` returns data (16 series grouped by cluster). ' +
      'The DAC lists emr_ec2 but the new connection never emits it.',
    fix: 'Use cloud.aws.elasticmapreduce.<Metric>.By.<Dim>',
    test: (q) => /cloud\.aws\.emr_ec2\./.test(q),
  },
  {
    id: 'match-operator-padded-literal',
    severity: 'blocking',
    message:
      'The `~` match operator is given a literal with leading or trailing whitespace. `~` matches, ' +
      'it does not test substrings, so the padding makes it match nothing. Verified: the padded ' +
      'form returned 0 rows and the trimmed form 1.',
    fix: 'Trim the literal, or use contains(<field>, "<text>") if a substring test was intended.',
    test: (q) => /~\s*"(?:\s+[^"]*|[^"]*\s+)"/.test(q),
  },
  {
    id: 'smartscape-name-semantics',
    severity: 'advisory',
    message:
      'Filters on a Smartscape node NAME. Classic and Smartscape hold different names for the same ' +
      'service — observed: "cuw-qa-mtrvl-1-blu-liveactivity - United.Mobile.Services.LiveActivity.Api" ' +
      'classically vs "United.Mobile.Services.LiveActivity.Api" in Smartscape. The filter may still ' +
      'run and silently select a different set.',
    fix: 'Confirm the match still selects the intended entities, or read the classic name via entityName(dt.entity.<type>).',
    test: (q) =>
      /(?:contains|startsWith|endsWith|matchesPhrase)\(\s*getNodeField\(\s*dt\.smartscape\.[\w:]+\s*,\s*"name"\s*\)/.test(q) ||
      /getNodeField\(\s*dt\.smartscape\.[\w:]+\s*,\s*"name"\s*\)\s*(?:~|==)/.test(q),
  },
  {
    id: 'metric-streams-left-unconverted',
    severity: 'advisory',
    message:
      'An AWS Metric Streams key (camelCase metric with concatenated dimensions). Most of these have ' +
      'a polled equivalent already flowing — 47 of 63 on nic55601, 27 of 45 on sfz80352 — so leaving ' +
      'it classic may be unnecessary.',
    fix: 'Re-run the rewriter; it swaps the key and renames the dimensions to the polled spelling.',
    test: (q) => /(?:dt\.)?cloud\.aws\.[a-z0-9_]+\.[a-z][A-Za-z0-9]*By[A-Z][A-Za-z0-9]*/.test(q),
  },
];

export interface LintFinding {
  ruleId: string;
  severity: LintSeverity;
  message: string;
  fix?: string;
  /** Where the query lives in the asset (tile path / section key). */
  location: string;
  excerpt: string;
}

/** Lint one query. */
export function lintQuery(query: string, location = ''): LintFinding[] {
  const live = liveQuery(query);
  const out: LintFinding[] = [];
  for (const r of LINT_RULES) {
    if (!r.test(live)) continue;
    out.push({
      ruleId: r.id,
      severity: r.severity,
      message: r.message,
      fix: r.fix,
      location,
      excerpt: live.replace(/\s+/g, ' ').trim().slice(0, 160),
    });
  }
  return out;
}

/**
 * Walk an asset's content and lint every DQL string in it. A notebook
 * section's `state.result` is skipped: it stores the output of a past run,
 * including the query that ran then (`result.input`, `result.value.metadata`),
 * which the engine never runs again. Counting it held two Prod notebooks
 * whose live queries were already fixed (Main P, dql alerts tests, 2026-12-01).
 */
export function lintAsset(content: unknown): LintFinding[] {
  const out: LintFinding[] = [];
  const walk = (x: any, path: string) => {
    if (!x || typeof x !== 'object') return;
    for (const [k, v] of Object.entries(x)) {
      if (k === 'result' && /(^|\/)state$/.test(path)) continue;
      if ((k === 'query' || k === 'value') && typeof v === 'string' && v.trim()) {
        out.push(...lintQuery(v, path || k));
      } else if (v && typeof v === 'object') {
        walk(v, path ? `${path}/${(v as any).key ?? k}` : String((v as any).key ?? k));
      }
    }
  };
  walk(content, '');
  return out;
}

export function summarize(findings: LintFinding[]): { blocking: number; advisory: number; byRule: Record<string, number> } {
  const byRule: Record<string, number> = {};
  let blocking = 0;
  let advisory = 0;
  for (const f of findings) {
    byRule[f.ruleId] = (byRule[f.ruleId] ?? 0) + 1;
    if (f.severity === 'blocking') blocking++;
    else advisory++;
  }
  return { blocking, advisory, byRule };
}
