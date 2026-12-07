// Public benefits eligibility cliff — wage steps, childcare subsidy, food benefit phase-out.
const income = (w: string, h: string) => `(${w}) * (${h})`;
const childcare = (inc: string) => `(gradual_phaseout ? max(0, childcare_max - floor(childcare_rate * max(0, ${inc} - childcare_limit) / 100)) : (${inc} <= childcare_limit ? childcare_max : 0))`;
const food = (inc: string) => `max(0, food_max - floor(food_rate * max(0, ${inc} + (childcare_counts_as_income ? ${childcare(inc)} : 0) - food_threshold) / 100))`;
const reassess = (w: string, h: string) => {
  const inc = income(w, h);
  return [
    { var: 'income', expr: inc },
    { var: 'childcare', expr: childcare(inc) },
    { var: 'food', expr: food(inc) },
    { var: 'net', expr: `${inc} + ${childcare(inc)} + ${food(inc)}` },
  ];
};

// Every action recalculates the whole chain, so each causal link is drawn for all three.
const everyAction = (from: string, to: string, label: string) => ['assess', 'raise', 'add_shift'].map((actionId) => ({ actionId, from, to, label, kind: 'flow' }));

export default {
  id: 'benefits' as const,
  title: 'Benefits Eligibility Cliff',
  domain: 'benefits',
  group: 'primary',
  tagline: 'Wage steps, childcare subsidy, food benefit phase-out',
  summary: 'A household\'s wage and hours rise step by step while a childcare subsidy and a food benefit are recalculated from monthly earnings.',
  depth: 13,
  sourceClauses: [
    { id: 'c1', text: 'A worker starts at {start_wage} an hour for 160 hours a month. The wage can rise a dollar at a time up to {max_wage}, and extra 20-hour shifts can be added.' },
    { id: 'c2', text: 'Childcare subsidy: {childcare_max} a month while monthly earnings are at or below {childcare_limit}.' },
    { id: 'c3', text: 'Above that limit the subsidy phases out gradually instead of ending outright: {gradual_phaseout}. If so, it shrinks by {childcare_rate} of each dollar earned above the limit, down to $0.' },
    { id: 'c4', text: 'Food benefit: {food_max} a month, reduced by {food_rate} of countable income above {food_threshold}, down to $0.' },
    { id: 'c5', text: 'A raise or extra hours must never leave the household with less in total.' },
    { id: 'c6', text: 'Earning more must never increase the food benefit.' },
    { id: 'c7', text: 'No benefit is ever negative.' },
    { id: 'c8', text: 'Caseworkers may grant hardship exceptions at their discretion.' },
  ],
  unsupportedClauses: [
    { clauseId: 'c8', text: 'Caseworkers may grant hardship exceptions at their discretion.', reason: 'Discretionary human judgment has no rule to formalize; any model of it would be invented rather than read from the policy.' },
  ],
  vars: [
    { name: 'assessed', type: 'bool', init: false, label: 'Benefits assessed' },
    { name: 'wage', type: 'int', init: 0, min: 0, max: 40, label: 'Hourly wage', unit: '$' },
    { name: 'hours', type: 'int', init: 160, min: 160, max: 200, label: 'Monthly hours', unit: 'h' },
    { name: 'income', type: 'int', init: 0, min: 0, max: 12000, label: 'Monthly earnings', unit: '$' },
    { name: 'childcare', type: 'int', init: 0, min: -3000, max: 3000, label: 'Childcare subsidy', unit: '$' },
    { name: 'food', type: 'int', init: 0, min: -3000, max: 3000, label: 'Food benefit', unit: '$' },
    { name: 'net', type: 'int', init: 0, min: -3000, max: 20000, label: 'Total resources', unit: '$' },
  ],
  params: [
    { id: 'start_wage', name: 'start_wage', label: 'Starting wage', type: 'int', value: 12, min: 8, max: 16, step: 1, unit: '$', clauseId: 'c1' },
    { id: 'max_wage', name: 'max_wage', label: 'Top wage explored', type: 'int', value: 20, min: 12, max: 30, step: 1, unit: '$', clauseId: 'c1' },
    { id: 'childcare_max', name: 'childcare_max', label: 'Childcare subsidy', type: 'int', value: 600, min: 0, max: 1200, step: 50, unit: '$', clauseId: 'c2' },
    { id: 'childcare_limit', name: 'childcare_limit', label: 'Childcare income limit', type: 'int', value: 2400, min: 1600, max: 4000, step: 100, unit: '$', clauseId: 'c2' },
    { id: 'gradual_phaseout', name: 'gradual_phaseout', label: 'Childcare subsidy phases out gradually', type: 'bool', value: false, clauseId: 'c3' },
    { id: 'childcare_rate', name: 'childcare_rate', label: 'Childcare phase-out rate', type: 'int', value: 50, min: 5, max: 100, step: 5, unit: '%', clauseId: 'c3' },
    { id: 'food_max', name: 'food_max', label: 'Food benefit', type: 'int', value: 500, min: 0, max: 800, step: 50, unit: '$', clauseId: 'c4' },
    { id: 'food_rate', name: 'food_rate', label: 'Food phase-out rate', type: 'int', value: 30, min: 5, max: 60, step: 5, unit: '%', clauseId: 'c4' },
    { id: 'food_threshold', name: 'food_threshold', label: 'Food benefit income threshold', type: 'int', value: 2600, min: 1000, max: 4000, step: 100, unit: '$', clauseId: 'c4' },
  ],
  assumptions: [
    {
      id: 'childcare_counts_as_income', clauseId: 'c4', label: 'Is the childcare subsidy countable income?',
      question: 'When the food benefit is calculated, does the childcare subsidy count as income?',
      yesLabel: 'Countable income for the food benefit is earnings plus the childcare subsidy.',
      noLabel: 'Countable income for the food benefit is earnings only; the childcare subsidy is disregarded.',
      defaultState: 'unknown', lean: false,
    },
  ],
  actions: [
    {
      id: 'assess', name: 'assess', label: 'Benefits assessed at starting wage', clauseId: 'c1',
      guardExpr: '!assessed',
      effects: [{ var: 'assessed', expr: 'true' }, { var: 'wage', expr: 'start_wage' }, ...reassess('start_wage', 'hours')],
      description: 'Initial assessment (must happen first before any raise or extra shift): the agency calculates both benefits from starting earnings.',
    },
    {
      id: 'raise', name: 'raise', label: 'Wage rises $1/hour', clauseId: 'c1',
      guardExpr: 'assessed && wage < max_wage',
      effects: [{ var: 'wage', expr: 'wage + 1' }, ...reassess('wage + 1', 'hours')],
      description: 'Requires initial assessment first. A one-dollar raise (up to the top wage); both benefits are recalculated.',
    },
    {
      id: 'add_shift', name: 'add_shift', label: 'Worker adds a 20-hour shift', clauseId: 'c1',
      guardExpr: 'assessed && hours < 200',
      effects: [{ var: 'hours', expr: 'hours + 20' }, ...reassess('wage', 'hours + 20')],
      description: 'Requires initial assessment first. Twenty more hours a month (up to 200 hours); both benefits are recalculated.',
    },
  ],
  invariants: [
    { id: 'raise_never_hurts', name: 'Earning more never costs the household', kind: 'step', english: 'After a raise or an extra shift, total resources (earnings plus both benefits) are never lower than before.', clauseId: 'c5', expr: '!prev_assessed || next_net >= prev_net' },
    { id: 'food_never_rises', name: 'Food benefit never rises with earnings', kind: 'step', english: 'Earning more never increases the food benefit.', clauseId: 'c6', expr: '!prev_assessed || next_food <= prev_food' },
    { id: 'benefits_non_negative', name: 'Benefits are never negative', kind: 'state', english: 'Neither benefit ever goes below zero.', clauseId: 'c7', expr: 'childcare >= 0 && food >= 0' },
  ],
  // What feeds what: earnings drive both benefits, and all three add up to what the household has.
  diagram: {
    entities: [
      { id: 'worker', label: 'Worker', role: 'wage × hours', vars: ['wage', 'hours'], row: 0, col: 0 },
      { id: 'earnings', label: 'Earnings', role: 'what the agency counts', vars: ['income'], row: 0, col: 1 },
      { id: 'food', label: 'Food benefit', role: 'tapers with income', vars: ['food'], row: 0, col: 2 },
      { id: 'childcare', label: 'Childcare subsidy', role: 'means-tested', vars: ['childcare'], row: 1, col: 0 },
      { id: 'household', label: 'Household', role: 'earnings + benefits', vars: ['net'], row: 1, col: 1 },
    ],
    edges: [
      ...everyAction('worker', 'earnings', 'earns'),
      ...everyAction('earnings', 'food', 'means test'),
      ...everyAction('earnings', 'childcare', 'means test'),
      ...everyAction('earnings', 'household', 'wages'),
      ...everyAction('childcare', 'household', 'subsidy'),
      ...everyAction('food', 'household', 'benefit'),
    ],
  },
  suggestedFixes: [
    {
      id: 'gradual', label: 'Replace the cliff with a gradual phase-out',
      english: 'Phase the childcare subsidy out gradually above the income limit instead of ending it outright.',
      edits: [{ kind: 'param', name: 'gradual_phaseout', value: true }],
    },
  ],
};
