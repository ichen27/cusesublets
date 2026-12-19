import type { HousingSearch, Listing } from "../shared/types";

export async function api<T>(
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch("/api" + path, {
    signal,
    method: body === undefined ? "GET" : "POST",
    credentials: "same-origin",
    headers:
      body instanceof FormData
        ? undefined
        : body === undefined
          ? undefined
          : { "Content-Type": "application/json" },
    body:
      body === undefined
        ? undefined
        : body instanceof FormData
          ? body
          : JSON.stringify(body),
  });
  const data: unknown = await response.json();
  if (!response.ok) {
    const message =
      typeof data === "object" && data !== null && "error" in data
        ? String(data.error)
        : "Something went wrong. Please try again.";
    throw new Error(message);
  }
  return data as T;
}

async function* pages<T>(path: string, signal?: AbortSignal) {
  let before: number | undefined;
  const separator = path.includes("?") ? "&" : "?";
  do {
    signal?.throwIfAborted();
    const suffix: string =
      before === undefined ? "" : separator + "before=" + before;
    const page: T & { nextCursor?: number } = await api(
      path + suffix,
      undefined,
      signal,
    );
    yield page;
    if (
      page.nextCursor !== undefined &&
      (!Number.isSafeInteger(page.nextCursor) ||
        page.nextCursor <= 0 ||
        page.nextCursor >= (before ?? Infinity))
    ) {
      throw new Error("Unable to load the next page. Please refresh.");
    }
    before = page.nextCursor;
  } while (before !== undefined);
}

export async function browseListings(): Promise<Listing[]> {
  const listings: Listing[] = [];
  for await (const page of pages<{ listings: Listing[] }>("/listings"))
    listings.push(...page.listings);
  return listings;
}

export type Match = {
  score: number;
  reasons: string[];
  listing?: Listing;
  search?: HousingSearch;
};
export async function getTopMatches(path: string, signal?: AbortSignal) {
  const matches: Match[] = [];
  const id = (match: Match) => (match.listing || match.search)!.id;
  for await (const page of pages<{ matches: Match[] }>(path, signal)) {
    matches.push(...page.matches);
    matches.sort((a, b) => b.score - a.score || id(a).localeCompare(id(b)));
    matches.splice(50);
  }
  return { matches };
}

export const money = (n: number) =>
  new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(n);
export const date = (s: string) =>
  new Date(s + "T12:00:00").toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });

export const syracuseToday = () =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());

export function availabilityLabel(listing: Listing, detail = false): string {
  const today = syracuseToday();
  const windows = (listing.availableStays ?? [listing]).filter(
    (stay) => stay.endDate > today,
  );
  if (!windows.length) return "No dates available";
  if (!detail && windows.length > 1)
    return windows.length + " available date ranges";
  return windows
    .map(({ startDate, endDate }) => {
      const yearsDiffer = startDate.slice(0, 4) !== endDate.slice(0, 4);
      const first =
        date(startDate) +
        (detail && yearsDiffer ? ", " + startDate.slice(0, 4) : "");
      return (
        first +
        " – " +
        date(endDate) +
        (detail ? ", " + endDate.slice(0, 4) : "")
      );
    })
    .join(" · ");
}
