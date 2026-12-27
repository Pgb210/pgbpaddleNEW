import { createCancellationToken } from "../lib/cancellation.js";
import type { Config } from "@netlify/functions";
import { asc, eq } from "drizzle-orm";
import { getDb } from "../../db/index.js";
import { bookingRequests, bookings } from "../../db/schema.js";
import { requireAdmin } from "../lib/auth.js";
import { checkAvailability, lockDate, serializeBooking, validateBooking } from "../lib/booking.js";
import { sendConfirmationEmail } from "../lib/email.js";
import { ApiError, checkOrigin, handleError, json, readBody } from "../lib/http.js";

export default async (request: Request) => {
  try {
    checkOrigin(request);
    if (request.method === "GET") {
      const adminView = new URL(request.url).searchParams.get("view") === "admin";
      if (adminView) await requireAdmin(request);
      const db = getDb();
      const availability = await db.transaction(async transaction => {
        const times = {
          booking_date: bookings.bookingDate, slot_time: bookings.slotTime, end_time: bookings.endTime,
        };
        const confirmed = transaction.select(adminView ? {
          ...times, id: bookings.id, name: bookings.name, email: bookings.email,
        } : times).from(bookings).orderBy(asc(bookings.bookingDate), asc(bookings.slotTime));
        const rows = await confirmed;
        const holds = await transaction.select({
          booking_date: bookingRequests.bookingDate, slot_time: bookingRequests.slotTime,
          end_time: bookingRequests.endTime, status: bookingRequests.status,
        }).from(bookingRequests).where(eq(bookingRequests.status, "PENDING"));
        return [...rows, ...holds];
      }, { isolationLevel: "repeatable read", accessMode: "read only" });
      return json(availability);
    }
    if (request.method === "POST") {
      await requireAdmin(request);
      const db = getDb();
      const details = validateBooking(await readBody(request));
      const cancellation = createCancellationToken();
      const created = await db.transaction(async transaction => {
        await lockDate(transaction, details.bookingDate);
        await checkAvailability(transaction, details);
        const [created] = await transaction.insert(bookings).values({ ...details, cancellationTokenHash: cancellation.hash }).returning();
        return created;
      });
      const emailSent = await sendConfirmationEmail(created, cancellation.token, new URL(request.url).origin);
      return json({ ...serializeBooking(created), email_sent: emailSent }, 201);
    }
    if (request.method === "DELETE") {
      await requireAdmin(request);
      const db = getDb();
      const id = new URL(request.url).searchParams.get("id");
      if (!id || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id)) throw new ApiError(400, "A valid booking ID is required.");
      const [deleted] = await db.delete(bookings).where(eq(bookings.id, id)).returning({ id: bookings.id });
      if (!deleted) throw new ApiError(404, "Booking not found.");
      return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
    }
    return json({ error: "Method not allowed." }, 405);
  } catch (error) {
    return handleError(error);
  }
};

export const config: Config = { path: "/api/bookings" };
