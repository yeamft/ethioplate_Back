// Role names as stored in public.profiles.role (see the CHECK constraint).
/** Can delete records and override operational data. */
export const MANAGER_ROLES = ["Administrator", "Branch Manager"];
/** May run a print gateway and change print jobs (was is_print_operator()). */
export const PRINT_OPERATOR_ROLES = [
    "Administrator",
    "Branch Manager",
    "Supervisor",
    "Cashier",
];
//# sourceMappingURL=roles.js.map