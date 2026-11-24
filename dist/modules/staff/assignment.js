// Staff role / inventory-location rules, ported from the frontend
// (stock-management.ts, inventory-access.ts, staff-management.ts,
// supabase/profile-assignment.ts). Keep the two in step until they move to a
// shared package.
export const STAFF_ROLES = [
    "Administrator",
    "Inventory Administrator",
    "Branch Manager",
    "Store Manager",
    "Department Manager",
    "Supervisor",
    "Cashier",
    "Waiter",
    "Kitchen Staff",
    "Bar Staff",
    "Bartender",
    "Butcher Staff",
    "Butcher House Staff",
    "Coffee House Staff",
    "Inventory Staff",
    "Storekeeper",
    "Reception",
    "Hotel Staff",
    "Procurement Officer",
    "Chef",
    "Event Coordinator",
    "Accountant",
    "Auditor",
];
export const CENTRAL_STOCK_LOCATIONS = ["Store 1", "Store 2"];
export const OPERATIONAL_STOCK_LOCATIONS = [
    "Main Bar",
    "VIP Bar",
    "Kitchen",
    "Butcher",
    "Coffee House",
];
export const STOCK_LOCATIONS = [
    ...CENTRAL_STOCK_LOCATIONS,
    ...OPERATIONAL_STOCK_LOCATIONS,
];
const STORE_ASSIGNMENT_ROLES = ["Storekeeper", "Inventory Staff", "Procurement Officer"];
/** Roles that must be tied to at least one inventory location. */
const ROLES_REQUIRING_LOCATION = new Set([
    "Bartender",
    "Bar Staff",
    "Kitchen Staff",
    "Chef",
    "Butcher House Staff",
    "Butcher Staff",
    "Coffee House Staff",
    ...STORE_ASSIGNMENT_ROLES,
]);
const isCentral = (loc) => CENTRAL_STOCK_LOCATIONS.includes(loc);
const isOperational = (loc) => OPERATIONAL_STOCK_LOCATIONS.includes(loc);
export const isStoreAssignmentRole = (role) => STORE_ASSIGNMENT_ROLES.includes(role);
/** Returns a user-facing error, or the profile columns to store. */
export function resolveAssignment(input) {
    const locations = input.assignedInventoryLocations?.length
        ? [...new Set(input.assignedInventoryLocations)]
        : input.assignedStore
            ? [input.assignedStore]
            : [];
    const storeRole = isStoreAssignmentRole(input.role);
    const assignedStore = storeRole ? (input.assignedStore ?? locations.find(isCentral)) : undefined;
    if (storeRole && !assignedStore)
        return { error: "Store roles must be assigned to Store 1 or Store 2." };
    if (!locations.length) {
        if (storeRole)
            return { error: "Store roles must be assigned to at least one central store." };
        if (ROLES_REQUIRING_LOCATION.has(input.role)) {
            return { error: "This role requires at least one inventory location assignment." };
        }
    }
    if (storeRole) {
        if (!locations.some(isCentral))
            return { error: "Store roles must include Store 1 and/or Store 2." };
        if (locations.some(isOperational)) {
            return { error: "Store roles cannot be assigned to operational departments." };
        }
    }
    return {
        assigned_store: storeRole ? (assignedStore ?? null) : null,
        assigned_inventory_locations: locations.length
            ? locations
            : assignedStore
                ? [assignedStore]
                : [],
    };
}
export function makeAvatar(name) {
    return (name
        .trim()
        .split(/\s+/)
        .map((part) => part[0] ?? "")
        .join("")
        .slice(0, 2)
        .toUpperCase() || "??");
}
/** Staff without an email get a unique internal address (they sign in by password only). */
export function generatedStaffEmail(name, suffix) {
    const slug = name
        .toLowerCase()
        .normalize("NFKD")
        .replace(/[̀-ͯ]/g, "")
        .replace(/[^a-z0-9]+/g, ".")
        .replace(/^\.+|\.+$/g, "")
        .slice(0, 40) || "staff";
    return `${slug}.${suffix}@staff.ethio-plate.local`;
}
//# sourceMappingURL=assignment.js.map