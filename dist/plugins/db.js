export function registerDb(app, db, sql) {
    app.decorate("db", db);
    app.decorate("sql", sql);
    app.addHook("onClose", async () => {
        await sql.end({ timeout: 5 });
    });
}
//# sourceMappingURL=db.js.map