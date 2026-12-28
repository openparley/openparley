export type PlanId = 'free' | 'team';
/** Plans sold through Polar; each has a Polar product. */
export type PaidPlanId = Exclude<PlanId, 'free'>;

export interface Plan {
  id: PlanId;
  name: string;
  /** Display only; the charged price is whatever the Polar product says. */
  price: string;
  /** Its members, on the workspace's settings page. */
  seats: string;
  maxMembers: number | null;
  maxProjects: number | null;
  maxThreads: number | null;
}

/** Team's free trial. Polar applies it (set on the product); shown here for the pages. */
export const TRIAL_DAYS = 31;

export const PLANS: Record<PlanId, Plan> = {
  free: {
    id: 'free',
    name: 'Free',
    price: '$0',
    seats: '2 members',
    // Two, not one: the first reviewer (a PM, a designer) shouldn't need a checkout. Team is for the whole team.
    maxMembers: 2,
    maxProjects: null,
    maxThreads: null,
  },
  team: {
    id: 'team',
    name: 'Team',
    price: '$19 a month',
    seats: 'unlimited members',
    maxMembers: null,
    maxProjects: null,
    maxThreads: null,
  },
};

export const isPlanId = (value: unknown): value is PlanId => typeof value === 'string' && Object.hasOwn(PLANS, value);

/** The workspace limits a plan grants; always all of them, so a plan change also lifts limits. */
export const planLimits = (plan: Plan) => ({ maxMembers: plan.maxMembers, maxProjects: plan.maxProjects, maxThreads: plan.maxThreads });
