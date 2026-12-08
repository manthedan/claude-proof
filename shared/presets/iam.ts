import { cl, ev, ip, bp, assume, act, inv, ent, edge } from './builders.ts';

const kill = (who: string, cond: string) => `(${cond} && ${who} == 'active') ? 'revoked' : ${who}`;

export default {
  id: 'iam' as const,
  title: 'Agent & Contractor Delegation',
  domain: 'iam',
  group: 'primary',
  tagline: 'Delegation hops, revocation, token expiry',
  summary: 'An employee delegates production access to a contractor, who delegates to an autonomous agent, which can delegate again. Access can end by revocation or by token expiry.',
  depth: 8,
  sourceClauses: cl([
    'An employee may delegate production access to a contractor.',
    'A contractor may delegate that access to an autonomous agent, and an agent may delegate onward to a sub-agent, up to {max_delegation_depth} from the employee.',
    'The employee can revoke the contractor\'s access at any time. Revocation cascades to everything delegated downstream: {cascade_on_revoke}',
    'Contractor tokens expire.',
    'No credential may stay live once the access it was delegated from has been revoked.',
    'No credential may stay live once the token it was delegated from has expired.',
    'Anything three hops from an accountable employee must never hold production access.',
    'Delegations should follow the principle of least privilege.',
  ]),
  unsupportedClauses: [{
    clauseId: 'c8', text: 'Delegations should follow the principle of least privilege.',
    reason: '"Least privilege" is a judgment about intent and scope. The model tracks who holds access, not whether each grant was the minimum necessary.',
  }],
  vars: [
    ev('contractor', ['none', 'active', 'revoked', 'expired'], 'none', 'Contractor access'),
    ev('agent', ['none', 'active', 'revoked'], 'none', 'Agent access'),
    ev('subagent', ['none', 'active', 'revoked'], 'none', 'Sub-agent access'),
  ],
  params: [
    ip('max_delegation_depth', 'Maximum delegation depth', 3, 1, 3, 1, 'c2', 'hops'),
    bp('cascade_on_revoke', 'Revocation cascades downstream', false, 'c3'),
  ],
  assumptions: [assume(
    'expiry_cascades', 'c4', 'Does token expiry cascade?',
    'When a contractor\'s token simply expires (nobody revoked it), are the credentials it delegated downstream killed too?',
    'Expiry ends downstream access: credentials delegated from an expired token are revoked.',
    'Expiry is routine: downstream credentials keep working until they are revoked or expire themselves.',
  )],
  actions: [
    act('employee_delegates', 'Employee delegates to contractor', 'c1', "contractor == 'none'",
      [['contractor', "'active'"]], 'Hop 1: an accountable human grants production access.'),
    act('contractor_delegates', 'Contractor delegates to agent', 'c2', "contractor == 'active' && agent == 'none' && max_delegation_depth >= 2",
      [['agent', "'active'"]], 'Hop 2: the contractor hands its access to an autonomous agent.'),
    act('agent_delegates', 'Agent delegates to sub-agent', 'c2', "agent == 'active' && subagent == 'none' && max_delegation_depth >= 3",
      [['subagent', "'active'"]], 'Hop 3: the agent mints a credential for another agent.'),
    act('employee_revokes', 'Employee revokes contractor', 'c3', "contractor == 'active'", [
      ['contractor', "'revoked'"], ['agent', kill('agent', 'cascade_on_revoke')], ['subagent', kill('subagent', 'cascade_on_revoke')],
    ], 'The employee withdraws the contractor\'s access.'),
    act('contractor_token_expires', 'Contractor token expires', 'c4', "contractor == 'active'", [
      ['contractor', "'expired'"], ['agent', kill('agent', 'expiry_cascades')], ['subagent', kill('subagent', 'expiry_cascades')],
    ], 'The contractor\'s token reaches its expiry time.'),
  ],
  invariants: [
    inv('revocation_is_transitive', 'Revocation reaches every hop', 'state', 'c5',
      "contractor != 'revoked' || (agent != 'active' && subagent != 'active')",
      'Once the contractor is revoked, no agent or sub-agent it delegated to still holds access.'),
    inv('expiry_ends_downstream', 'Expiry ends downstream access', 'state', 'c6',
      "contractor != 'expired' || (agent != 'active' && subagent != 'active')",
      'Once the contractor\'s token has expired, no agent or sub-agent it delegated to still holds access.'),
    inv('depth_cap', 'No third-hop access', 'state', 'c7', "subagent != 'active'",
      'A sub-agent, three hops from an accountable employee, never holds production access.'),
  ],
  diagram: {
    entities: [
      ent('employee', 'Employee', 'root authority', [], 0, 0),
      ent('contractor', 'Contractor', 'hop 1 · via employee', ['contractor'], 0, 1),
      ent('agent', 'Agent', 'hop 2 · via contractor', ['agent'], 1, 1),
      ent('subagent', 'Sub-agent', 'hop 3 · via agent', ['subagent'], 1, 0),
    ],
    edges: [
      edge('employee_delegates', 'employee', 'contractor', 'delegates'),
      edge('employee_revokes', 'employee', 'contractor', 'revokes'),
      edge('contractor_delegates', 'contractor', 'agent', 'delegates'),
      edge('agent_delegates', 'agent', 'subagent', 'delegates'),
      edge('contractor_token_expires', 'contractor', 'contractor', 'token expires'),
    ],
  },
  suggestedFixes: [{
    id: 'cap_and_cascade', label: 'Depth cap + cascading revocation',
    english: 'Cap delegation at two hops, make revocation cascade, and state that token expiry ends downstream access too.',
    allowDeadActions: true,
    edits: [
      { kind: 'param', name: 'max_delegation_depth', value: 2 },
      { kind: 'param', name: 'cascade_on_revoke', value: true },
      { kind: 'assumption', id: 'expiry_cascades', value: 'yes' },
    ],
  }],
};
