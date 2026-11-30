"use client";

import Link from "next/link";
import { useSyncExternalStore } from "react";
import { festivalOn, type Festival } from "@/lib/festivals";

/**
 * The card under the home page heading. Out of season it is a search box:
 * the one thing a reader arriving with a name or a line in mind wants
 * first, and the nine-day plan already has its own place in the header.
 * During Navratri the card is the Navratri paath, and around Diwali it
 * opens the homecoming - Rama's return to Ayodhya at the start of Uttar
 * Kand.
 *
 * The site is a static export, so the build cannot know the date; the
 * festival is chosen in the browser after mount, and the server-rendered
 * card is the out-of-season one so nothing flashes a wrong festival.
 */
type Copy = {
  title: string;
  sub?: string;
  text: string;
  cta: string;
  href: string;
};

const FESTIVAL_COPY: Record<"en" | "hi", Record<Festival["key"], Copy>> = {
  en: {
    navratri: {
      title: "Navratri Ramayana Paath",
      sub: "(नवाह्न पारायण)",
      text: "The complete Ramcharitmanas in nine days, following the traditional विश्राम pauses.",
      cta: "See the nine-day plan →",
      href: "/navahn-parayan",
    },
    diwali: {
      title: "Diwali: Rama returns to Ayodhya",
      sub: "(दीपावली)",
      text: "The homecoming after fourteen years — Bharat's vigil, the pushpak landing, Ayodhya lit for the night the festival remembers. Uttar Kand, dohas 1 to 12.",
      cta: "Read the homecoming →",
      href: "/uttar-kand/doha/1",
    },
  },
  hi: {
    navratri: {
      title: "नवरात्रि रामायण पाठ",
      text: "नवाह्न पारायण — नौ विश्रामों के अनुसार नौ दिनों में सम्पूर्ण मानस का पाठ।",
      cta: "नौ दिन की योजना देखें →",
      href: "/hi/navahn-parayan",
    },
    diwali: {
      title: "दीपावली: श्रीराम का अयोध्या आगमन",
      text: "चौदह वर्ष बाद घर वापसी — भरत की प्रतीक्षा, पुष्पक का उतरना, दीपों से सजी अयोध्या। उत्तरकाण्ड, दोहा 1 से 12।",
      cta: "आगमन प्रसंग पढ़ें →",
      href: "/hi/uttar-kand/doha/1",
    },
  },
};

/**
 * The search page is one page for both languages: it takes English,
 * Devanagari and transliteration alike, so the Hindi home sends there too.
 */
const SEARCH_COPY = {
  en: {
    title: "Search the verses",
    text: "A name, a line or a verse number — in English, Hindi or transliteration, across both Ramayanas.",
    placeholder: "Hanuman, मंगल भवन, Sundar Kand doha 1…",
    button: "Search",
  },
  hi: {
    title: "श्लोक खोजें",
    text: "नाम, पंक्ति या दोहा संख्या — हिन्दी, अंग्रेज़ी या रोमन लिपि में, दोनों रामायणों में।",
    placeholder: "हनुमान, मंगल भवन, सुन्दरकाण्ड दोहा 1…",
    button: "खोजें",
  },
};

// The date is read once, in the browser; the server snapshot is "no
// festival", which is also what every reader sees until hydration.
const noSubscription = () => () => {};
const festivalNow = () => festivalOn(new Date());
const festivalOnServer = () => null;

export default function SeasonalBanner({ lang }: { lang: "en" | "hi" }) {
  const festival = useSyncExternalStore<Festival["key"] | null>(
    noSubscription,
    festivalNow,
    festivalOnServer
  );

  if (!festival) return <SearchCard lang={lang} />;

  const copy = FESTIVAL_COPY[lang][festival];
  return (
    <Link href={copy.href} className="block mb-10 group" prefetch={false}>
      <div className="card p-6 flex flex-wrap items-center justify-between gap-4 hover:border-[#fb923c] hover:shadow-xl hover:-translate-y-1 hover:scale-[1.02] cursor-pointer transition-all duration-300 ease-out">
        <div>
          <h2 className="text-lg font-semibold mb-1">
            {copy.title}
            {copy.sub && (
              <>
                {" "}
                <span className="font-devanagari font-normal text-[var(--muted)]">{copy.sub}</span>
              </>
            )}
          </h2>
          <p className="text-sm text-[var(--muted)]">{copy.text}</p>
        </div>
        <span className="px-4 py-2 rounded-lg text-sm font-medium bg-[var(--accent)] text-white group-hover:opacity-90 transition-opacity whitespace-nowrap">
          {copy.cta}
        </span>
      </div>
    </Link>
  );
}

/**
 * A plain GET form: it works before any script runs and lands on
 * /search?q=…, which the search page already reads.
 */
function SearchCard({ lang }: { lang: "en" | "hi" }) {
  const copy = SEARCH_COPY[lang];
  return (
    <form action="/search" method="get" className="card p-6 mb-10" role="search">
      <label htmlFor="home-search" className="block text-lg font-semibold mb-1">
        {copy.title}
      </label>
      <p className="text-sm text-[var(--muted)] mb-4">{copy.text}</p>
      <div className="flex flex-wrap gap-2">
        <input
          id="home-search"
          type="search"
          name="q"
          placeholder={copy.placeholder}
          autoComplete="off"
          className="flex-1 min-w-[12rem] px-4 py-2.5 rounded-lg border border-[var(--card-border)] bg-[var(--background)] text-[var(--foreground)] placeholder:text-[var(--muted)] focus:outline-none focus:border-[var(--accent)] transition-colors"
        />
        <button
          type="submit"
          className="px-5 py-2.5 rounded-lg text-sm font-medium bg-[var(--accent)] text-white hover:opacity-90 transition-opacity whitespace-nowrap"
        >
          {copy.button}
        </button>
      </div>
    </form>
  );
}
