/**
 * Resolves subscription-based gym and branch limits for a billing plan.
 * Starter & Growth: 1 gym, 1 branch
 * Pro: 1 gym, up to 5 active branches
 * Enterprise: configurable via billing_plans (max_gyms, max_branches; -1 = unlimited)
 */
const resolvePlanLimits = (planRow) => {
  const planName = (planRow?.name || "Starter").trim();
  const key = planName.toLowerCase();

  if (key === "starter" || key === "growth") {
    return {
      planName,
      maxGyms: 1,
      maxBranches: 1,
    };
  }

  if (key === "pro") {
    return {
      planName,
      maxGyms: 1,
      maxBranches: 5,
    };
  }

  const parsedGyms =
    planRow?.max_gyms !== undefined && planRow?.max_gyms !== null
      ? Number(planRow.max_gyms)
      : -1;
  const parsedBranches =
    planRow?.max_branches !== undefined && planRow?.max_branches !== null
      ? Number(planRow.max_branches)
      : -1;

  return {
    planName,
    maxGyms: Number.isNaN(parsedGyms) ? -1 : parsedGyms,
    maxBranches: Number.isNaN(parsedBranches) ? -1 : parsedBranches,
  };
};

module.exports = {
  resolvePlanLimits,
};
