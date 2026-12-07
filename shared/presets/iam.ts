// Agent & Contractor IAM delegation — hops, revocation, token expiry.
const kill = (who: string, cond: string) => `(${cond} && ${who} == 'active') ? 'revoked' : ${who}`;

export default {
  id: 'iam' as const,
  title: 'Agent & Contractor Delegation',
  domain: 'iam',
  group: 'primary',
  tagline: 'Delegation hops, revocation, token expiry',
  summary: 'An employee delegates production access to a contractor, who delegates to an autonomous agent, which can delegate again. Access can end by revocation or by token expiry.',
  depth: 8,
  sourceClauses: [
    { id: 'c1', text: 'An employee may delegate production access to a contractor.' },
    { id: 'c2', text: 'A contractor may delegate that access to an autonomous agent, and an agent may delegate onward to a sub-agent, up to {max_delegation_depth} from the employee.' },
    { id: 'c3', text: 'The employee can revoke the contractor\'s access at any time. Revocation cascades to everything delegated downstream: {cascade_on_revoke}' },
    { id: 'c4', text: 'Contractor tokens expire.' },
    { id: 'c5', text: 'No credential may stay live once the access it was delegated from has been revoked.' },
    { id: 'c6', text: 'No credential may stay live once the token it was delegated from has expired.' },
    { id: 'c7', text: 'Anything three hops from an accountable employee must never hold production access.' },
    { id: 'c8', text: 'Delegations should follow the principle of least privilege.' },
  ],
  unsupportedClauses: [
    { clauseId: 'c8', text: 'Delegations should follow the principle of least privilege.', reason: '"Least privilege" is a judgment about intent and scope. The model tracks who holds access, not whether each grant was the minimum necessary.' },
  ],
  vars: [
    { name: 'contractor', type: 'enum', values: ['none', 'active', 'revoked', 'expired'], init: 'none', label: 'Contractor access' },
    { name: 'agent', type: 'enum', values: ['none', 'active', 'revoked'], init: 'none', label: 'Agent access' },
    { name: 'subagent', type: 'enum', values: ['none', 'active', 'revoked'], init: 'none', label: 'Sub-agent access' },
  ],
  params: [
    { id: 'max_delegation_depth', name: 'max_delegation_depth', label: 'Maximum delegation depth', type: 'int', value: 3, min: 1, max: 3, step: 1, unit: 'hops', clauseId: 'c2' },
    { id: 'cascade_on_revoke', name: 'cascade_on_revoke', label: 'Revocation cascades downstream', type: 'bool', value: false, clauseId: 'c3' },
  ],
  assumptions: [
    {
      id: 'expiry_cascades', clauseId: 'c4', label: 'Does token expiry cascade?',
      question: 'When a contractor\'s token simply expires (nobody revoked it), are the credentials it delegated downstream killed too?',
      yesLabel: 'Expiry ends downstream access: credentials delegated from an expired token are revoked.',
      noLabel: 'Expiry is routine: downstream credentials keep working until they are revoked or expire themselves.',
      defaultState: 'unknown', lean: true,
    },
  ],
  actions: [
    {
      id: 'employee_delegates', name: 'employee_delegates', label: 'Employee delegates to contractor', clauseId: 'c1',
      guardExpr: "contractor == 'none'",
      effects: [{ var: 'contractor', expr: "'active'" }],
      description: 'Hop 1: an accountable human grants production access.',
    },
    {
      id: 'contractor_delegates', name: 'contractor_delegates', label: 'Contractor delegates to agent', clauseId: 'c2',
      guardExpr: "contractor == 'active' && agent == 'none' && max_delegation_depth >= 2",
      effects: [{ var: 'agent', expr: "'active'" }],
      description: 'Hop 2: the contractor hands its access to an autonomous agent.',
    },
    {
      id: 'agent_delegates', name: 'agent_delegates', label: 'Agent delegates to sub-agent', clauseId: 'c2',
      guardExpr: "agent == 'active' && subagent == 'none' && max_delegation_depth >= 3",
      effects: [{ var: 'subagent', expr: "'active'" }],
      description: 'Hop 3: the agent mints a credential for another agent.',
    },
    {
      id: 'employee_revokes', name: 'employee_revokes', label: 'Employee revokes contractor', clauseId: 'c3',
      guardExpr: "contractor == 'active'",
      effects: [
        { var: 'contractor', expr: "'revoked'" },
        { var: 'agent', expr: kill('agent', 'cascade_on_revoke') },
        { var: 'subagent', expr: kill('subagent', 'cascade_on_revoke') },
      ],
      description: 'The employee withdraws the contractor\'s access.',
    },
    {
      id: 'contractor_token_expires', name: 'contractor_token_expires', label: 'Contractor token expires', clauseId: 'c4',
      guardExpr: "contractor == 'active'",
      effects: [
        { var: 'contractor', expr: "'expired'" },
        { var: 'agent', expr: kill('agent', 'expiry_cascades') },
        { var: 'subagent', expr: kill('subagent', 'expiry_cascades') },
      ],
      description: 'The contractor\'s token reaches its expiry time.',
    },
  ],
  invariants: [
    { id: 'revocation_is_transitive', name: 'Revocation reaches every hop', kind: 'state', english: 'Once the contractor is revoked, no agent or sub-agent it delegated to still holds access.', clauseId: 'c5', expr: "contractor != 'revoked' || (agent != 'active' && subagent != 'active')" },
    { id: 'expiry_ends_downstream', name: 'Expiry ends downstream access', kind: 'state', english: 'Once the contractor\'s token has expired, no agent or sub-agent it delegated to still holds access.', clauseId: 'c6', expr: "contractor != 'expired' || (agent != 'active' && subagent != 'active')" },
    { id: 'depth_cap', name: 'No third-hop access', kind: 'state', english: 'A sub-agent, three hops from an accountable employee, never holds production access.', clauseId: 'c7', expr: "subagent != 'active'" },
  ],
  // Who holds access, and through whom. The canvas draws this; the checker ignores it.
  diagram: {
    entities: [
      { id: 'employee', label: 'Employee', role: 'root authority', vars: [], row: 0, col: 0 },
      { id: 'contractor', label: 'Contractor', role: 'hop 1 · via employee', vars: ['contractor'], row: 0, col: 1 },
      { id: 'agent', label: 'Agent', role: 'hop 2 · via contractor', vars: ['agent'], row: 1, col: 1 },
      { id: 'subagent', label: 'Sub-agent', role: 'hop 3 · via agent', vars: ['subagent'], row: 1, col: 0 },
    ],
    edges: [
      { actionId: 'employee_delegates', from: 'employee', to: 'contractor', label: 'delegates', kind: 'flow' },
      { actionId: 'employee_revokes', from: 'employee', to: 'contractor', label: 'revokes', kind: 'flow' },
      { actionId: 'contractor_delegates', from: 'contractor', to: 'agent', label: 'delegates', kind: 'flow' },
      { actionId: 'agent_delegates', from: 'agent', to: 'subagent', label: 'delegates', kind: 'flow' },
      { actionId: 'contractor_token_expires', from: 'contractor', to: 'contractor', label: 'token expires', kind: 'flow' },
    ],
  },
  suggestedFixes: [
    {
      id: 'cap_and_cascade', label: 'Depth cap + cascading revocation',
      english: 'Cap delegation at two hops, make revocation cascade, and state that token expiry ends downstream access too.',
      allowDeadActions: true,
      edits: [
        { kind: 'param', name: 'max_delegation_depth', value: 2 },
        { kind: 'param', name: 'cascade_on_revoke', value: true },
        { kind: 'assumption', id: 'expiry_cascades', value: 'yes' },
      ],
    },
  ],
};
