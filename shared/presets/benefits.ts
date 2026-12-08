import { cl, iv, bv, ip, bp, assume, act, inv, ent, edge } from './builders.ts';

const income = (w: string, h: string) => `(${w}) * (${h})`;
const childcare = (inc: string) =>
  `(gradual_phaseout ? max(0, childcare_max - floor(childcare_rate * max(0, ${inc} - childcare_limit) / 100)) : (${inc} <= childcare_limit ? childcare_max : 0))`;
const food = (inc: string) =>
  `max(0, food_max - floor(food_rate * max(0, ${inc} + (childcare_counts_as_income ? ${childcare(inc)} : 0) - food_threshold) / 100))`;
const reassess = (w: string, h: string): [string, string][] => {
  const inc = income(w, h);
  return [['income', inc], ['childcare', childcare(inc)], ['food', food(inc)], ['net', `${inc} + ${childcare(inc)} + ${food(inc)}`]];
};
const everyAction = (from: string, to: string, label: string) =>
  ['assess', 'raise', 'add_shift'].map((actionId) => edge(actionId, from, to, label));

export default {
  id: 'benefits' as const,
  title: 'Benefits Eligibility Cliff',
  domain: 'benefits',
  group: 'primary',
  tagline: 'Wage steps, childcare subsidy, food benefit phase-out',
  summary: 'A household\'s wage and hours rise step by step while a childcare subsidy and a food benefit are recalculated from monthly earnings.',
  depth: 13,
  sourceClauses: cl([
    'A worker starts at {start_wage} an hour for 160 hours a month. The wage can rise a dollar at a time up to {max_wage}, and extra 20-hour shifts can be added.',
    'Childcare subsidy: {childcare_max} a month while monthly earnings are at or below {childcare_limit}.',
    'Above that limit the subsidy phases out gradually instead of ending outright: {gradual_phaseout}. If so, it shrinks by {childcare_rate} of each dollar earned above the limit, down to $0.',
    'Food benefit: {food_max} a month, reduced by {food_rate} of countable income above {food_threshold}, down to $0.',
    'A raise or extra hours must never leave the household with less in total.',
    'Earning more must never increase the food benefit.',
    'No benefit is ever negative.',
    'Caseworkers may grant hardship exceptions at their discretion.',
  ]),
  unsupportedClauses: [{
    clauseId: 'c8', text: 'Caseworkers may grant hardship exceptions at their discretion.',
    reason: 'Discretionary human judgment has no rule to formalize; any model of it would be invented rather than read from the policy.',
  }],
  vars: [
    bv('assessed', false, 'Benefits assessed'),
    iv('wage', 0, 0, 40, 'Hourly wage', '$'),
    iv('hours', 160, 160, 200, 'Monthly hours', 'h'),
    iv('income', 0, 0, 12000, 'Monthly earnings', '$'),
    iv('childcare', 0, -3000, 3000, 'Childcare subsidy', '$'),
    iv('food', 0, -3000, 3000, 'Food benefit', '$'),
    iv('net', 0, -3000, 20000, 'Total resources', '$'),
  ],
  params: [
    ip('start_wage', 'Starting wage', 12, 8, 16, 1, 'c1', '$'),
    ip('max_wage', 'Top wage explored', 20, 12, 30, 1, 'c1', '$'),
    ip('childcare_max', 'Childcare subsidy', 600, 0, 1200, 50, 'c2', '$'),
    ip('childcare_limit', 'Childcare income limit', 2400, 1600, 4000, 100, 'c2', '$'),
    bp('gradual_phaseout', 'Childcare subsidy phases out gradually', false, 'c3'),
    ip('childcare_rate', 'Childcare phase-out rate', 50, 5, 100, 5, 'c3', '%'),
    ip('food_max', 'Food benefit', 500, 0, 800, 50, 'c4', '$'),
    ip('food_rate', 'Food phase-out rate', 30, 5, 60, 5, 'c4', '%'),
    ip('food_threshold', 'Food benefit income threshold', 2600, 1000, 4000, 100, 'c4', '$'),
  ],
  assumptions: [assume(
    'childcare_counts_as_income', 'c4', 'Is the childcare subsidy countable income?',
    'When the food benefit is calculated, does the childcare subsidy count as income?',
    'Countable income for the food benefit is earnings plus the childcare subsidy.',
    'Countable income for the food benefit is earnings only; the childcare subsidy is disregarded.',
    false,
  )],
  actions: [
    act('assess', 'Benefits assessed at starting wage', 'c1', '!assessed',
      [['assessed', 'true'], ['wage', 'start_wage'], ...reassess('start_wage', 'hours')],
      'Initial assessment (must happen first before any raise or extra shift): the agency calculates both benefits from starting earnings.'),
    act('raise', 'Wage rises $1/hour', 'c1', 'assessed && wage < max_wage',
      [['wage', 'wage + 1'], ...reassess('wage + 1', 'hours')],
      'Requires initial assessment first. A one-dollar raise (up to the top wage); both benefits are recalculated.'),
    act('add_shift', 'Worker adds a 20-hour shift', 'c1', 'assessed && hours < 200',
      [['hours', 'hours + 20'], ...reassess('wage', 'hours + 20')],
      'Requires initial assessment first. Twenty more hours a month (up to 200 hours); both benefits are recalculated.'),
  ],
  invariants: [
    inv('raise_never_hurts', 'Earning more never costs the household', 'step', 'c5', '!prev_assessed || next_net >= prev_net',
      'After a raise or an extra shift, total resources (earnings plus both benefits) are never lower than before.'),
    inv('food_never_rises', 'Food benefit never rises with earnings', 'step', 'c6', '!prev_assessed || next_food <= prev_food',
      'Earning more never increases the food benefit.'),
    inv('benefits_non_negative', 'Benefits are never negative', 'state', 'c7', 'childcare >= 0 && food >= 0',
      'Neither benefit ever goes below zero.'),
  ],
  diagram: {
    entities: [
      ent('worker', 'Worker', 'wage × hours', ['wage', 'hours'], 0, 0),
      ent('earnings', 'Earnings', 'what the agency counts', ['income'], 0, 1),
      ent('food', 'Food benefit', 'tapers with income', ['food'], 0, 2),
      ent('childcare', 'Childcare subsidy', 'means-tested', ['childcare'], 1, 0),
      ent('household', 'Household', 'earnings + benefits', ['net'], 1, 1),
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
  suggestedFixes: [{
    id: 'gradual', label: 'Replace the cliff with a gradual phase-out',
    english: 'Phase the childcare subsidy out gradually above the income limit instead of ending it outright.',
    edits: [{ kind: 'param', name: 'gradual_phaseout', value: true }],
  }],
};
