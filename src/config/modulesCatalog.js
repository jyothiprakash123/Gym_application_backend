/**
 * Central catalog for all platform modules and default subscription plan entitlements.
 * Edit module names, routes, categories, or plan defaults here instead of hardcoding in controllers/middleware.
 */

const MODULES_CATALOG = [
  { id: "dashboard", name: "Dashboard", path: "/dashboard", icon: "LayoutDashboard", category: "Core", description: "Overview KPIs, financial summary, charts, and recent activity", is_enabled: true, plan: "Starter" },
  { id: "gym", name: "Gym", path: "/gyms", icon: "Building", category: "Core", description: "Manage gym profiles, details, and subscription assignments", is_enabled: true, plan: "Growth" },
  { id: "branches", name: "Branches", path: "/branches", icon: "Building2", category: "Core", description: "Configure gym branches and location-level access", is_enabled: true, plan: "Growth" },
  { id: "members", name: "Members", path: "/members", icon: "Users", category: "People", description: "Register, manage, track memberships, duplicate & view member profiles", is_enabled: true, plan: "Starter" },
  { id: "staff", name: "Staff", path: "/staff", icon: "Briefcase", category: "People", description: "Manage instructors, front desk staff, payroll and shifts", is_enabled: true, plan: "Growth" },
  { id: "users", name: "Manage Users", path: "/users", icon: "UserCog", category: "People", description: "Manage gym user accounts and role assignments", is_enabled: true, plan: "Growth" },
  { id: "leads_crm", name: "Leads / CRM", path: "/leads-crm", icon: "Target", category: "People", description: "Capture prospects, conversion pipelines, and sales follow-ups", is_enabled: true, plan: "Growth" },
  { id: "attendance", name: "Attendance", path: "/attendance", icon: "Calendar", category: "Operations", description: "Daily check-ins, manual logs, qr codes, and attendance history", is_enabled: true, plan: "Starter" },
  { id: "face_fingerprint", name: "Face & Fingerprint", path: "/face-fingerprint", icon: "Fingerprint", category: "Operations", description: "Biometric device synchronization and access turnstile control", is_enabled: true, plan: "Growth" },
  { id: "membership_plans", name: "Membership Plans", path: "/membership-plans", icon: "Award", category: "Operations", description: "Create, configure packages, tiers, discounts, and validity", is_enabled: true, plan: "Starter" },
  { id: "payments", name: "Payments", path: "/payments", icon: "CreditCard", category: "Finance", description: "Payment records, fee collection, tax calculation and receipts", is_enabled: true, plan: "Starter" },
  { id: "expenses", name: "Expenses", path: "/expenses", icon: "TrendingDown", category: "Finance", description: "Track gym overheads, maintenance, utility bills and equipment costs", is_enabled: true, plan: "Growth" },
  { id: "equipment", name: "Equipment", path: "/equipment", icon: "Dumbbell", category: "Operations", description: "Inventory maintenance, servicing logs, warranty & asset values", is_enabled: true, plan: "Pro" },
  { id: "achievements", name: "Achievements", path: "/achievements", icon: "Trophy", category: "Engagement", description: "Milestones, badges, streak rewards for member retention", is_enabled: true, plan: "Starter" },
  { id: "reviews", name: "Reviews", path: "/reviews", icon: "Star", category: "Engagement", description: "Collect member testimonials, NPS ratings, and suggestions", is_enabled: true, plan: "Pro" },
  { id: "billing_invoices", name: "Billing & Invoices", path: "/billing-invoices", icon: "Receipt", category: "Finance", description: "Automated recurring billing, invoicing and GST tax filing", is_enabled: true, plan: "Pro" },
  { id: "coupons_referrals", name: "Coupons & Referrals", path: "/coupons-referrals", icon: "Tag", category: "Finance", description: "Discount promo codes, member referral rewards program", is_enabled: true, plan: "Pro" },
  { id: "roles_permissions", name: "Roles & Permissions", path: "/roles-permissions", icon: "Shield", category: "Finance & Admin", description: "Manage staff roles and module access permissions", is_enabled: true, plan: "Starter" },
  { id: "reports", name: "Reports", path: "/reports", icon: "BarChart3", category: "Analytics", description: "Revenue graphs, attendance trends, member growth dashboards", is_enabled: true, plan: "Pro" },
  { id: "ai_support_chatbot", name: "AI Support Chatbot", path: "/ai-support-chatbot", icon: "Bot", category: "AI Features", description: "24/7 AI virtual assistant for inquiries and FAQ responses", is_enabled: true, plan: "Enterprise" },
  { id: "attendance_insights", name: "Attendance Insights", path: "/attendance-insights", icon: "Brain", category: "AI Features", description: "Peak-hour predictions and member attendance behavioral forecasting", is_enabled: true, plan: "Enterprise" },
  { id: "churn_prediction", name: "Churn Prediction", path: "/churn-prediction", icon: "AlertTriangle", category: "AI Features", description: "Detect members at risk of quitting before membership expires", is_enabled: true, plan: "Enterprise" },
  { id: "revenue_forecast", name: "Revenue Forecast", path: "/revenue-forecast", icon: "TrendingUp", category: "AI Features", description: "Financial forecasting and monthly recurring revenue projections", is_enabled: true, plan: "Enterprise" },
  { id: "workout_diet_ai", name: "Workout / Diet AI", path: "/workout-diet-ai", icon: "Sparkles", category: "AI Features", description: "AI generated workout routines and personalized nutrition diets", is_enabled: true, plan: "Enterprise" },
  { id: "trainer_portal", name: "Trainer Portal", path: "/trainer-portal", icon: "GraduationCap", category: "Portals", description: "Dedicated trainer dashboard for client schedules & workout tracking", is_enabled: true, plan: "Enterprise" },
  { id: "member_portal", name: "Member Portal", path: "/member-portal", icon: "UserCheck", category: "Portals", description: "Member self-service portal for renewal, workouts and attendance", is_enabled: true, plan: "Enterprise" },
  { id: "notifications", name: "Notifications", path: "/notifications", icon: "Bell", category: "System", description: "Automated WhatsApp, SMS, and in-app member expiry reminders", is_enabled: true, plan: "Growth" },
  { id: "settings", name: "Settings", path: "/settings", icon: "Settings", category: "System", description: "Organization settings, roles, preferences, and platform configuration", is_enabled: true, plan: "Starter" },
  { id: "workflow", name: "Workflow", path: "/workflow", icon: "GitBranch", category: "System", description: "Overall application flow diagram and module availability by subscription plan", is_enabled: true, plan: "Starter" },
];

const DEFAULT_PLAN_MODULES = {
  Starter: ["dashboard", "members", "attendance", "membership_plans", "payments", "notifications", "settings", "workflow"],
  Growth: ["dashboard", "members", "attendance", "membership_plans", "payments", "gym", "branches", "staff", "users", "leads_crm", "expenses", "notifications", "settings", "workflow"],
  Pro: ["dashboard", "members", "attendance", "membership_plans", "payments", "gym", "branches", "staff", "users", "leads_crm", "expenses", "notifications", "settings", "workflow"],
  Enterprise: ["dashboard", "members", "attendance", "membership_plans", "payments", "gym", "branches", "staff", "users", "leads_crm", "expenses", "notifications", "settings", "workflow"],
};

module.exports = {
  MODULES_CATALOG,
  DEFAULT_PLAN_MODULES,
};
