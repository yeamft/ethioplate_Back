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
] as const;

export const CENTRAL_STOCK_LOCATIONS = ["Store 1", "Store 2"] as const;
export const OPERATIONAL_STOCK_LOCATIONS = [
  "Main Bar",
  "VIP Bar",
  "Kitchen",
  "Butcher",
  "Coffee House",
] as const;
export const STOCK_LOCATIONS = [
  ...CENTRAL_STOCK_LOCATIONS,
  ...OPERATIONAL_STOCK_LOCATIONS,
] as const;

type CentralStockLocation = (typeof CENTRAL_STOCK_LOCATIONS)[number];
type StockLocation = (typeof STOCK_LOCATIONS)[number];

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

const isCentral = (loc: string): loc is CentralStockLocation =>
  (CENTRAL_STOCK_LOCATIONS as readonly string[]).includes(loc);
const isOperational = (loc: string) =>
  (OPERATIONAL_STOCK_LOCATIONS as readonly string[]).includes(loc);

export const isStoreAssignmentRole = (role: string) => STORE_ASSIGNMENT_ROLES.includes(role);

export type AssignmentInput = {
  role: string;
  assignedStore?: CentralStockLocation;
  assignedInventoryLocations?: StockLocation[];
};

/** Returns a user-facing error, or the profile columns to store. */
export function resolveAssignment(
  input: AssignmentInput,
):
  | { error: string }
  | { assigned_store: CentralStockLocation | null; assigned_inventory_locations: StockLocation[] } {
  const locations: StockLocation[] = input.assignedInventoryLocations?.length
    ? [...new Set(input.assignedInventoryLocations)]
    : input.assignedStore
      ? [input.assignedStore]
      : [];
  const storeRole = isStoreAssignmentRole(input.role);
  const assignedStore = storeRole ? (input.assignedStore ?? locations.find(isCentral)) : undefined;

  if (storeRole && !assignedStore)
    return { error: "Store roles must be assigned to Store 1 or Store 2." };

  if (!locations.length) {
    if (storeRole) return { error: "Store roles must be assigned to at least one central store." };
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

export function makeAvatar(name: string) {
  return (
    name
      .trim()
      .split(/\s+/)
      .map((part) => part[0] ?? "")
      .join("")
      .slice(0, 2)
      .toUpperCase() || "??"
  );
}

/** Staff without an email get a unique internal address (they sign in by password only). */
export function generatedStaffEmail(name: string, suffix: string) {
  const slug =
    name
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[^a-z0-9]+/g, ".")
      .replace(/^\.+|\.+$/g, "")
      .slice(0, 40) || "staff";
  return `${slug}.${suffix}@staff.ethio-plate.local`;
}
