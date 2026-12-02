import { STAFF_ROLES } from "../staff/assignment.js";
const roles = (...list) => list;
const union = (...groups) => [...new Set(groups.flat())];
/** Full restaurant management (the same screens as an Administrator). */
export const ADMIN_ROLES = roles("Administrator", "Branch Manager", "Supervisor");
/** Take orders and settle bills. */
export const POS_ROLES = union(ADMIN_ROLES, roles("Cashier", "Waiter", "Bartender", "Bar Staff"));
/** Kitchen, bar, butchery and coffee stations. */
export const STATION_ROLES = roles("Kitchen Staff", "Chef", "Bartender", "Bar Staff", "Butcher Staff", "Butcher House Staff", "Coffee House Staff");
/** Reservations, rooms and events. */
export const FRONT_DESK_ROLES = roles("Reception", "Hotel Staff", "Event Coordinator");
/** Change stock settings and per-location stock policies. */
export const STOCK_CONFIG_ROLES = union(ADMIN_ROLES, roles("Inventory Administrator", "Store Manager", "Department Manager", "Storekeeper", "Inventory Staff"));
/** Stock, suppliers, purchases and expenses (everyone with the stock screens, except the Auditor). */
export const BACK_OFFICE_ROLES = union(STOCK_CONFIG_ROLES, roles("Procurement Officer", "Accountant"), STATION_ROLES);
/** Every role except the read-only Auditor. */
export const ALL_WRITER_ROLES = STAFF_ROLES.filter((role) => role !== "Auditor");
/** /catalog/:name writes. A catalog missing here is limited to administrators. */
export const CATALOG_WRITE_POLICY = {
    "menu-items": { write: ADMIN_ROLES, deactivate: ADMIN_ROLES },
    "menu-categories": { write: ADMIN_ROLES, deactivate: ADMIN_ROLES },
    stations: { write: ADMIN_ROLES, deactivate: ADMIN_ROLES },
    // The POS and reservations update a table's status; adding or removing tables is management.
    "dining-tables": { write: union(POS_ROLES, FRONT_DESK_ROLES), deactivate: ADMIN_ROLES },
    "stock-items": { write: ALL_WRITER_ROLES, deactivate: BACK_OFFICE_ROLES },
    suppliers: { write: BACK_OFFICE_ROLES, deactivate: BACK_OFFICE_ROLES },
    reservations: {
        write: union(POS_ROLES, FRONT_DESK_ROLES),
        deactivate: union(POS_ROLES, FRONT_DESK_ROLES),
    },
    customers: {
        write: union(POS_ROLES, FRONT_DESK_ROLES),
        deactivate: union(ADMIN_ROLES, FRONT_DESK_ROLES),
    },
    // Sales lines are recorded by the POS and by staff consumption (open to every role).
    "sales-records": { write: ALL_WRITER_ROLES, deactivate: ADMIN_ROLES },
    "expense-records": { write: BACK_OFFICE_ROLES, deactivate: BACK_OFFICE_ROLES },
    "purchase-orders": { write: BACK_OFFICE_ROLES, deactivate: BACK_OFFICE_ROLES },
    "daily-purchases": { write: BACK_OFFICE_ROLES, deactivate: BACK_OFFICE_ROLES },
    "cash-advances": { write: BACK_OFFICE_ROLES, deactivate: BACK_OFFICE_ROLES },
    "daily-purchase-settings": { write: BACK_OFFICE_ROLES, deactivate: BACK_OFFICE_ROLES },
    "petty-cash-funds": { write: BACK_OFFICE_ROLES, deactivate: BACK_OFFICE_ROLES },
    "petty-cash-ledger": { write: BACK_OFFICE_ROLES, deactivate: BACK_OFFICE_ROLES },
    // Staff accept and update QR guest orders.
    "guest-orders": { write: POS_ROLES, deactivate: POS_ROLES },
};
export function catalogWritePolicy(name) {
    return CATALOG_WRITE_POLICY[name] ?? { write: ADMIN_ROLES, deactivate: ADMIN_ROLES };
}
/** /modules/:key/records writes that are narrower than "every writer". */
const MODULE_WRITE_POLICY = {
    "restaurant-branches": ADMIN_ROLES,
    "branch-printers": POS_ROLES,
    "staff-members": ADMIN_ROLES,
    staff: ADMIN_ROLES,
    "staff-shift-templates": ADMIN_ROLES,
    "staff-audit": ADMIN_ROLES,
    "waiter-closings": POS_ROLES,
    "pos-stored-receipts": POS_ROLES,
    "stock-inventory-settings": STOCK_CONFIG_ROLES,
    "stock-location-policies": STOCK_CONFIG_ROLES,
    // Written by the server's data reset; clients only read it.
    __meta__: ADMIN_ROLES,
};
/**
 * Other modules (the stock ledger and vouchers, system settings, printer audit…)
 * are written in the background by many roles, so every writer may write them
 * until that logic moves to the server.
 */
export function moduleWriteRoles(moduleKey) {
    return MODULE_WRITE_POLICY[moduleKey] ?? ALL_WRITER_ROLES;
}
export const canWrite = (allowed, role) => allowed.includes(role);
//# sourceMappingURL=permissions.js.map