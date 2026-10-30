// Integration test of the demo clinic. The test builds its business with core's own commands, which a plugin never
// imports, so these imports reach into the repo by path.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closeDb, getTenant, publishSchedule, withTenantTx } from "@appointit/plugin-sdk/server";
import type { CommandContext } from "@appointit/plugin-sdk/server";
import { createTenant } from "../../../booking-and-cms/packages/testing/src";
import { generateKeyring } from "../../../booking-and-cms/packages/core/src/kernel";
import { createLocation } from "../../../booking-and-cms/packages/core/src/tenancy";
import { dentalDb } from "../server/db-types";
import { listRecalls } from "../server/plans";
import { applyDentalSetup, SERVICES_PACK } from "./index";
import { applyDentalDemo } from "./demo";

const LOCATION = { name: "Main", timeZone: "America/New_York", currency: "USD", policy: { noticeMin: 0, horizonDays: 365 } };

async function countOf(tenantId: string, table: "resource" | "booking" | "customer"): Promise<number> {
  return withTenantTx(tenantId, async (tx) =>
    Number((await tx.selectFrom(table).select((eb) => eb.fn.countAll<string>().as("n")).where("tenant_id", "=", tenantId).executeTakeFirstOrThrow()).n),
  );
}

beforeAll(() => {
  vi.stubEnv("APP_ENCRYPTION_KEYS", generateKeyring("k1")); // the medical history is stored encrypted
});

afterAll(async () => {
  await closeDb();
});

describe("the dental demo clinic", () => {
  it("builds on the setup pack: team, hours, published services, bookings, and the three demo patients; the name stays", async () => {
    const tenantId = await createTenant({ name: "Demo business" });
    const ctx: CommandContext = { tenantId, actor: { type: "system" } };
    const location = await createLocation.run(ctx, LOCATION);
    // What choosing the business type does first: no team exists yet, so the services start as drafts.
    await applyDentalSetup(ctx);

    await applyDentalDemo(ctx, { locationId: location.id, resources: {} });

    expect((await getTenant(tenantId)).name).toBe("Demo business");
    const found = await withTenantTx(tenantId, async (tx) => {
      const services = await tx.selectFrom("service").select("current_version").where("tenant_id", "=", tenantId).execute();
      const hours = await tx.selectFrom("schedule").select("id").where("tenant_id", "=", tenantId).where("resource_id", "is", null).execute();
      const alerts = await dentalDb(tx).selectFrom("plg_dental_medical_history").select("has_alerts").where("tenant_id", "=", tenantId).execute();
      const plans = await dentalDb(tx).selectFrom("plg_dental_treatment_plan").select(["title", "status"]).where("tenant_id", "=", tenantId).execute();
      return { services, hours, alerts, plans };
    });
    expect(await countOf(tenantId, "resource")).toBe(10);
    expect(await countOf(tenantId, "booking")).toBe(5);
    expect(await countOf(tenantId, "customer")).toBe(8);
    expect(found.hours).toHaveLength(1);
    expect(found.services).toHaveLength(SERVICES_PACK.length);
    expect(found.services.every((service) => service.current_version !== null)).toBe(true);
    expect(found.alerts).toEqual([{ has_alerts: true }]);
    expect(found.plans).toEqual([{ title: "Lower left restoration", status: "draft" }]);
    expect((await listRecalls(tenantId)).rows).toHaveLength(1);
  });

  it("keeps a business's own opening hours and leaves out the bookings that do not fit them", async () => {
    const tenantId = await createTenant({ name: "Bright Smiles" });
    const ctx: CommandContext = { tenantId, actor: { type: "system" } };
    const location = await createLocation.run(ctx, LOCATION);
    const ownHours = ([1, 2, 3, 4, 5] as const).map((day) => ({ day, ranges: [{ start: "10:00", end: "16:00" }] }));
    await publishSchedule.run(ctx, { locationId: location.id, effectiveFrom: "2026-01-01", rules: ownHours });
    await applyDentalSetup(ctx);

    await applyDentalDemo(ctx, { locationId: location.id, resources: {} });

    expect((await getTenant(tenantId)).name).toBe("Bright Smiles");
    const hours = await withTenantTx(tenantId, (tx) =>
      tx.selectFrom("schedule").select(["rules", "status"]).where("tenant_id", "=", tenantId).where("resource_id", "is", null).execute(),
    );
    expect(hours).toHaveLength(1);
    expect(hours[0]).toMatchObject({ rules: ownHours, status: "active" });
    // The two 09:00 bookings are before these hours; 10:30, 14:00 and 11:00 fit.
    expect(await countOf(tenantId, "booking")).toBe(3);
    expect(await countOf(tenantId, "resource")).toBe(10);
  });
});
