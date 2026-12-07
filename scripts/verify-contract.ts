import { extractContractDigestHeader, extractSpecDigest, base64ToUtf8, sha256Hex } from '../shared/codegen.ts';

function pyName(id: string) {
  return String(id).replace(/[^A-Za-z0-9_]/g, '_');
}

function pyVal(v: unknown) {
  return typeof v === 'boolean' ? (v ? 'True' : 'False') : typeof v === 'number' ? String(v) : JSON.stringify(String(v));
}

function parsePyBlock(src: string, name: string): string | null {
  const re = new RegExp(`^${name} = \\{([\\s\\S]*?)^\\}$`, 'm');
  const m = re.exec(src);
  return m ? m[1] : null;
}

interface LockedContract {
  vars?: { name: string; type: string; init: number | boolean | string; min?: number; max?: number; values?: string[] }[];
  params?: { name: string; type: string; value: number | boolean }[];
  actions?: { id: string; guardPy: string; effects: { var: string; py: string }[] }[];
  invariants?: { id: string; kind?: string; py: string }[];
}

export function verifyContractDigest(specMd: string, testModelPy: string, expectedDigestOpt?: string) {
  const reasons: string[] = [];
  const normalizedPy = testModelPy.replace(/\r\n/g, '\n');
  const pinned = typeof expectedDigestOpt === 'string' && expectedDigestOpt.trim().length > 0;
  const verificationMode = pinned ? 'pinned' as const : 'self_consistency_only' as const;
  const modeNote = pinned
    ? undefined
    : 'Self-consistency check only: no expectedDigest was supplied. Pass expectedDigest from generate_handoff to pin these files against a prior handoff.';

  const header = extractContractDigestHeader(normalizedPy);
  const b64Match = /^CONTRACT_STATEMENTS_B64 = "([A-Za-z0-9+/=]+)"$/m.exec(normalizedPy);
  const specShaMatch = /^SPEC_MD_SHA256 = "([0-9a-f]{64})"$/m.exec(normalizedPy);
  const specInfo = extractSpecDigest(specMd);
  if (!header.ok) reasons.push(header.reason);
  if (!b64Match) reasons.push('test_model.py is missing CONTRACT_STATEMENTS_B64.');
  if (!specShaMatch) reasons.push('test_model.py is missing SPEC_MD_SHA256.');
  if (!specInfo.ok) reasons.push(specInfo.reason);
  if (reasons.length) {
    return {
      ok: true,
      valid: false,
      pinned,
      verificationMode,
      ...(modeNote ? { note: modeNote } : {}),
      expectedDigest: pinned ? expectedDigestOpt!.trim().toLowerCase() : (header.ok ? header.recordedDigest : null),
      recordedDigest: header.ok ? header.recordedDigest : null,
      computedDigest: null,
      specDigest: specInfo.ok ? specInfo.specDigest : null,
      reasons,
    };
  }
  const { recordedDigest, bodyWithoutHeader } = header as { ok: true; recordedDigest: string; bodyWithoutHeader: string };
  const { specDigest, canonicalSpec } = specInfo as { ok: true; specDigest: string; canonicalSpec: string };
  const recordedSpecSha256 = specShaMatch![1];

  let statementsJson = '';
  let locked: LockedContract = {};
  try {
    statementsJson = base64ToUtf8(b64Match![1]);
    locked = JSON.parse(statementsJson) as LockedContract;
  } catch {
    return {
      ok: true,
      valid: false,
      pinned,
      verificationMode,
      ...(modeNote ? { note: modeNote } : {}),
      expectedDigest: pinned ? expectedDigestOpt!.trim().toLowerCase() : recordedDigest,
      recordedDigest,
      computedDigest: null,
      specDigest,
      reasons: ['CONTRACT_STATEMENTS_B64 does not decode to valid UTF-8 JSON.'],
    };
  }
  const computedDigest = sha256Hex(bodyWithoutHeader);
  const computedSpecSha256 = sha256Hex(canonicalSpec);
  if (computedDigest !== recordedDigest) reasons.push(`CONTRACT_SHA256 mismatch: test_model.py header records ${recordedDigest}, full-file hash computed ${computedDigest} (test_model.py was modified).`);
  if (computedSpecSha256 !== recordedSpecSha256) reasons.push(`SPEC.md content mismatch: test_model.py SPEC_MD_SHA256 records ${recordedSpecSha256}, SPEC.md hashed to ${computedSpecSha256} (SPEC.md was modified).`);
  if (specDigest !== computedDigest.slice(0, 16)) reasons.push(`SPEC.md digest ${specDigest} does not match computed contract digest ${computedDigest.slice(0, 16)}.`);
  if (specDigest !== recordedDigest.slice(0, 16)) reasons.push(`SPEC.md digest ${specDigest} does not match test_model.py ${recordedDigest.slice(0, 16)}.`);

  if (pinned) {
    const want = expectedDigestOpt!.trim().toLowerCase();
    if (!/^[0-9a-f]{16}$/.test(want) && !/^[0-9a-f]{64}$/.test(want)) {
      reasons.push(`expectedDigest must be 16 or 64 lowercase hex characters, got "${expectedDigestOpt}".`);
    } else {
      const okComputed = want.length === 64 ? computedDigest === want : computedDigest.startsWith(want);
      const okRecorded = want.length === 64 ? recordedDigest === want : recordedDigest.startsWith(want);
      const okSpec = specDigest === want.slice(0, 16);
      if (!okComputed) reasons.push(`expectedDigest ${want} does not match computed digest ${computedDigest}.`);
      if (!okRecorded) reasons.push(`expectedDigest ${want} does not match test_model.py CONTRACT_SHA256 ${recordedDigest}.`);
      if (!okSpec) reasons.push(`expectedDigest ${want.slice(0, 16)} does not match SPEC.md digest ${specDigest}.`);
    }
  }

  // Cross-check semantic consistency of PARAMS, ACTIONS, and invariants against CONTRACT_STATEMENTS_B64.
  if (Array.isArray(locked.params)) {
    const block = parsePyBlock(bodyWithoutHeader, 'PARAMS');
    if (block === null) {
      reasons.push('test_model.py is missing PARAMS block.');
    } else {
      const actualParams = new Map<string, string>();
      for (const rawLine of block.split(/\r?\n/)) {
        const line = rawLine.replace(/#.*$/, '').trim();
        if (!line) continue;
        const m = /^"([^"]+)":\s*(True|False|-?\d+),?$/.exec(line);
        if (!m) {
          reasons.push(`Unrecognized entry in locked PARAMS: "${line}".`);
          continue;
        }
        actualParams.set(m[1], m[2]);
      }
      const expectedKeys = new Set(locked.params.map((p) => p.name));
      for (const key of actualParams.keys()) {
        if (!expectedKeys.has(key)) reasons.push(`Unexpected extra param "${key}" in locked PARAMS.`);
      }
      for (const p of locked.params) {
        const got = actualParams.get(p.name);
        const want = pyVal(p.value);
        if (got !== want) reasons.push(`Locked param "${p.name}" in test_model.py (${got ?? 'missing'}) does not match CONTRACT_STATEMENTS_B64 (${want}).`);
      }
    }
  }

  if (Array.isArray(locked.actions)) {
    const actionsBlock = parsePyBlock(bodyWithoutHeader, 'ACTIONS');
    if (actionsBlock === null) {
      reasons.push('test_model.py is missing ACTIONS block.');
    } else {
      const actualActions = new Map<string, [string, string]>();
      for (const rawLine of actionsBlock.split(/\r?\n/)) {
        const line = rawLine.replace(/#.*$/, '').trim();
        if (!line) continue;
        const m = /^"([^"]+)":\s*\(([A-Za-z0-9_]+),\s*([A-Za-z0-9_]+)\),?$/.exec(line);
        if (!m) {
          reasons.push(`Unrecognized entry in locked ACTIONS: "${line}".`);
          continue;
        }
        actualActions.set(m[1], [m[2], m[3]]);
      }
      const expectedIds = new Set(locked.actions.map((a) => a.id));
      for (const id of actualActions.keys()) {
        if (!expectedIds.has(id)) reasons.push(`Unexpected extra action "${id}" in locked ACTIONS.`);
      }
      for (const act of locked.actions) {
        const fn = pyName(act.id);
        const pair = actualActions.get(act.id);
        if (!pair || pair[0] !== `guard_${fn}` || pair[1] !== `effects_${fn}`) {
          reasons.push(`Locked action "${act.id}" in ACTIONS does not bind (guard_${fn}, effects_${fn}).`);
        }
        const guardRe = new RegExp(`^def guard_${fn}\\(s, P, A\\):\\n([ \\t]+return .+)$`, 'm');
        const guardMatch = guardRe.exec(bodyWithoutHeader);
        if (!guardMatch || guardMatch[1].trim() !== `return ${act.guardPy}`) {
          reasons.push(`Locked action guard "${act.id}" in test_model.py does not match CONTRACT_STATEMENTS_B64.`);
        }
        const effRe = new RegExp(`^def effects_${fn}\\(s, P, A\\):\\n([ \\t]+return \\{[\\s\\S]*?^[ \\t]+\\})$`, 'm');
        const effMatch = effRe.exec(bodyWithoutHeader);
        const expectedEffLines = ['return {', ...act.effects.map((e) => `${JSON.stringify(e.var)}: _fit(${JSON.stringify(e.var)}, ${e.py}),`), '}'];
        const actualEffLines = effMatch ? effMatch[1].split('\n').map((l) => l.trim()).filter(Boolean) : null;
        if (!actualEffLines || actualEffLines.length !== expectedEffLines.length || actualEffLines.some((l, i) => l !== expectedEffLines[i])) {
          reasons.push(`Locked action effects "${act.id}" in test_model.py does not match CONTRACT_STATEMENTS_B64.`);
        }
      }
    }
  }

  for (const inv of locked.invariants ?? []) {
    const fnName = `inv_${pyName(inv.id)}`;
    const fnRe = new RegExp(`^def ${fnName}\\([^)]*\\):\\n([ \\t]+return .+)$`, 'm');
    const fnMatch = fnRe.exec(bodyWithoutHeader);
    if (!fnMatch || fnMatch[1].trim() !== `return ${inv.py}`) {
      reasons.push(`Locked invariant "${inv.id}" in test_model.py does not match CONTRACT_STATEMENTS_B64.`);
    }
  }
  return {
    ok: true,
    valid: reasons.length === 0,
    pinned,
    verificationMode,
    ...(modeNote ? { note: modeNote } : {}),
    expectedDigest: pinned ? expectedDigestOpt!.trim().toLowerCase() : recordedDigest,
    recordedDigest,
    computedDigest,
    specDigest,
    reasons,
  };
}
