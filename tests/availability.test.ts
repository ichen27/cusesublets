import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import worker from "../worker/index";
import { availabilityLabel, browseListings, getTopMatches } from "../src/api";
import type { Listing } from "../shared/types";
import { filterListings } from "../src/search";

let db: DatabaseSync;
const home = {
  startDate: "2027-01-01",
  endDate: "2027-05-01",
  price: 800,
  lat: 43.03,
  lng: -76.13,
  amenities: ["Furnished", "Wi-Fi"],
  roomType: "Private room",
};
const search = {
  startDate: "2027-02-01",
  endDate: "2027-04-01",
  maxBudget: 950,
  roomType: "Private room",
  requiredAmenities: ["Furnished"],
  preferredAmenities: ["Wi-Fi"],
  areas: [
    {
      id: "campus",
      label: "Campus",
      points: [
        { lat: 43.01, lng: -76.16 },
        { lat: 43.01, lng: -76.1 },
        { lat: 43.07, lng: -76.1 },
        { lat: 43.07, lng: -76.16 },
      ],
    },
  ],
};

function addListing(id: string, overrides = {}) {
  db.prepare(
    `INSERT INTO listings(id,ownerId,status,leaseStatus,permissionStatus,data)
    VALUES(?,'host','approved','verified','verified',?)`,
  ).run(id, JSON.stringify({ ...home, ...overrides }));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-19T12:00:00Z"));
  db = new DatabaseSync(":memory:");
  for (const file of readdirSync("migrations")
    .filter((f) => f.endsWith(".sql"))
    .sort())
    db.exec(readFileSync("migrations/" + file, "utf8"));
  for (const id of ["host", "buyer", "renter"])
    db.prepare(
      "INSERT INTO users(id,name,email,identity) VALUES(?,?,?,'verified')",
    ).run(id, id, id + "@example.test");
  db.exec(
    "INSERT INTO sessions VALUES('aa','host',2000000000000),('bb','renter',2000000000000)",
  );
  addListing("home");
  db.prepare(
    `INSERT INTO seeker_requests(id,ownerId,status,data,createdAt,updatedAt,profileSearch)
    VALUES('plan','renter','active',?,'2026','2026',1)`,
  ).run(JSON.stringify(search));
});

afterEach(() => {
  db.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// Run the real Worker routes and migration SQL without external services.
async function get<T>(path: string, session = ""): Promise<T> {
  const env = {
    APP_ENV: "development",
    DB: {
      prepare: (sql: string) => ({
        bind: (...values: SQLInputValue[]) => ({
          all: () => ({ results: db.prepare(sql).all(...values) }),
          first: () => db.prepare(sql).get(...values) ?? null,
        }),
      }),
    },
  } as unknown as Parameters<typeof worker.fetch>[1];
  const response = await worker.fetch(
    new Request("http://localhost/api/" + path, {
      headers: { Cookie: "cuse_session=" + session },
    }),
    env,
  );
  expect(response.status).toBe(200);
  return response.json() as Promise<T>;
}

type Page = { listings: Listing[]; nextCursor?: number };
type Results = {
  matches: Array<{ listing?: Listing; search?: { id: string } }>;
};
const renter = () =>
  get<Results>("matches?sourceType=search&sourceId=plan", "bb");
const host = () =>
  get<Results>("matches?sourceType=listing&sourceId=home", "aa");

it("keeps occupied dates out of both match directions and date filters", async () => {
  expect((await renter()).matches).toHaveLength(1);
  expect((await host()).matches).toHaveLength(1);
  db.exec(`
    INSERT INTO conversations(id,listingId,buyerId,sellerId,createdAt,updatedAt)
      VALUES('conversation','home','buyer','host','2026','2026');
    INSERT INTO offers(id,listingId,buyerId,sellerId,amount,startDate,endDate,conversationId,proposedBy)
      VALUES('offer','home','buyer','host',800,'2027-02-15','2027-03-01','conversation','buyer');
    INSERT INTO bookings(id,offerId,listingId,buyerId,sellerId,amount,startDate,endDate,createdAt)
      VALUES('reservation','offer','home','buyer','host',800,'2027-02-15','2027-03-01','2026');
  `);
  expect((await renter()).matches).toEqual([]);
  expect((await host()).matches).toEqual([]);
  const page = await get<Page>("listings");
  const own = await get<Page>("mine", "aa");
  const detail = await get<{ listing: Listing }>("listings/home");
  expect(own.listings[0].availableStays).toEqual(
    page.listings[0].availableStays,
  );
  expect(detail.listing.availableStays).toEqual(
    page.listings[0].availableStays,
  );
  expect(JSON.stringify(own)).not.toMatch(
    /buyer|reservation|conversation|offer/,
  );
  expect(availabilityLabel(page.listings[0])).toBe("2 available date ranges");
  expect(availabilityLabel(page.listings[0], true)).toBe(
    "Jan 1 – Feb 15, 2027 · Mar 1 – May 1, 2027",
  );
  expect(JSON.stringify(page)).not.toMatch(
    /buyer|reservation|conversation|offer/,
  );
  expect(
    filterListings(page.listings, {
      startDate: search.startDate,
      endDate: search.endDate,
    }),
  ).toEqual([]);
  for (const interval of [
    { startDate: "2027-01-01", endDate: "2027-02-15" },
    { startDate: "2027-03-01", endDate: "2027-05-01" },
  ]) {
    db.prepare("UPDATE seeker_requests SET data=?").run(
      JSON.stringify({ ...search, ...interval }),
    );
    expect((await renter()).matches).toHaveLength(1);
    expect((await host()).matches).toHaveLength(1);
    expect(filterListings(page.listings, interval)).toHaveLength(1);
  }
  db.prepare("UPDATE seeker_requests SET data=?").run(JSON.stringify(search));
  db.exec(`
    INSERT INTO conversations(id,listingId,buyerId,sellerId,createdAt,updatedAt)
      VALUES('second','home','renter','host','2026','2026');
    INSERT INTO offers(id,listingId,buyerId,sellerId,amount,startDate,endDate,conversationId,proposedBy)
      VALUES('second','home','renter','host',800,'2027-02-01','2027-04-01','second','renter');
  `);
  const second =
    db.prepare(`INSERT INTO bookings(id,offerId,listingId,buyerId,sellerId,amount,startDate,endDate,createdAt)
    VALUES('second','second','home','renter','host',800,'2027-02-01','2027-04-01','2026')`);
  expect(() => second.run()).toThrow("Booking dates overlap");
  db.exec("UPDATE bookings SET status='cancelled'");
  expect((await renter()).matches).toHaveLength(1);
  expect((await host()).matches).toHaveLength(1);
  expect(second.run().changes).toBe(1);
});

it("removes expired approvals before paging at Syracuse midnight", async () => {
  for (let i = 0; i < 501; i++)
    addListing("expired" + i, {
      startDate: "2026-01-01",
      endDate: "2026-12-19",
    });
  vi.setSystemTime(new Date("2026-12-19T04:59:59Z"));
  expect((await get<Page>("listings")).listings).toHaveLength(200);
  vi.setSystemTime(new Date("2026-12-19T05:00:00Z"));
  expect((await get<Page>("listings")).listings.map((l) => l.id)).toEqual([
    "home",
  ]);
  expect((await renter()).matches[0]?.listing?.id).toBe("home");
});

it("continues browsing and ranks older matches above more than 500 newer candidates", async () => {
  for (let i = 0; i < 501; i++)
    addListing("newer" + i, { amenities: ["Furnished"] });
  vi.stubGlobal("fetch", async (path: string) =>
    Response.json(await get<Page>(path.replace("/api/", ""))),
  );
  const browserResults = await browseListings();
  expect(browserResults).toHaveLength(502);
  expect(browserResults.at(-1)?.id).toBe("home");
  const ids = new Set<string>();
  let page = await get<Page>("listings");
  for (;;) {
    for (const listing of page.listings) {
      expect(ids.has(listing.id)).toBe(false);
      ids.add(listing.id);
    }
    if (!page.nextCursor) break;
    page = await get<Page>("listings?before=" + page.nextCursor);
  }
  expect(ids.size).toBe(502);
  const { matches } = await renter();
  expect(matches).toHaveLength(50);
  expect(matches[0]?.listing?.id).toBe("home");
});

it("includes older eligible searches when a host has over 500 newer candidates", async () => {
  for (let i = 0; i < 501; i++) {
    const id = "renter" + i;
    db.prepare("INSERT INTO users(id,name,email) VALUES(?,?,?)").run(
      id,
      id,
      id + "@example.test",
    );
    db.prepare(
      `INSERT INTO seeker_requests(id,ownerId,status,data,createdAt,updatedAt,profileSearch)
      VALUES(?,?,'active',?,'2026-12-10','2026-12-10',1)`,
    ).run(id, id, JSON.stringify({ ...search, preferredAmenities: [] }));
  }
  const { matches } = await host();
  expect(matches).toHaveLength(50);
  expect(matches[0]?.search?.id).toBe("plan");
});

it("continues a bounded ranking request and keeps the global top 50", async () => {
  for (let i = 0; i < 1001; i++)
    addListing("newer" + i, { amenities: ["Furnished"] });
  const fetch = vi.fn(async (path: string) =>
    Response.json(await get<Results>(path.replace("/api/", ""), "bb")),
  );
  vi.stubGlobal("fetch", fetch);
  const { matches } = await getTopMatches(
    "/matches?sourceType=search&sourceId=plan",
  );
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(matches).toHaveLength(50);
  expect(matches[0].listing?.id).toBe("home");
});

it("stops on a repeated cursor instead of looping", async () => {
  const fetch = vi.fn(async () =>
    Response.json({ listings: [], nextCursor: 5 }),
  );
  vi.stubGlobal("fetch", fetch);
  await expect(browseListings()).rejects.toThrow("next page");
  expect(fetch).toHaveBeenCalledTimes(2);
});
