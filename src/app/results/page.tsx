"use client";

export const dynamic = "force-dynamic";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useUser } from "@clerk/nextjs";
import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { AppHeader } from "@/components/AppHeader";
import { OpportunityScorePanel } from "@/components/OpportunityScorePanel";
import { RecommendationHistoryPanel } from "@/components/RecommendationHistoryPanel";
import { PriceTargetResultsPanel } from "@/components/PriceTargetResultsPanel";
import { MarketSalesContextPanel } from "@/components/MarketSalesContextPanel";
import { RecommendationInsightPanel } from "@/components/RecommendationInsightPanel";
import { SimilarSetsSection } from "@/components/SimilarSetsSection";
import { DataFreshnessRow } from "@/components/DataFreshnessRow";
import { SetNotFoundExperience } from "@/components/SetNotFoundExperience";
import { SetImage } from "@/components/SetImage";
import { SetScarcityBadge } from "@/components/SetScarcityBadge";
import {
  DEFAULT_DATA_SOURCE,
  DEFAULT_LAST_UPDATED,
} from "@/lib/freshness";
import { hapticImpact, hapticSuccess } from "@/lib/haptics";
import { posthog } from "@/src/lib/posthog";
import { getPortfolioItem, loadPortfolio } from "@/lib/portfolio";
import type { Analysis, Condition, PortfolioCondition } from "@/lib/analyze";
import {
  isSetRetired,
  isSetRetiringSoon,
} from "@/lib/analyze";
import {
  isListingFormatsResponse,
  listingTextForTab,
  type ListingFormatsResponse,
} from "@/lib/listing-formats";
import {
  getListingTextForTab,
  recordListingShare,
  shareWithNativeOrClipboard,
} from "@/lib/listing-share";
import { buildCompareHref } from "@/lib/compare-url";
import { buildBenchmarkHref } from "@/lib/benchmark-url";
import { buildPortfolioFitHref } from "@/lib/portfolio-fit-url";
import { buildProfitCalculatorHref } from "@/lib/profit-calculator-url";
import { buildSimulatorHref } from "@/lib/simulator-url";
import {
  estimateRetirementYear,
  getRetirementImpactMetrics,
  projectValueYearsAheadFromSet,
  retirementProbabilityForActive,
  simulateInvestmentFromSet,
} from "@/lib/investmentSimulator";
import { PortfolioAddFlow } from "@/components/PortfolioAddFlow";
import { CurrencyAutoDetectBanner } from "@/components/CurrencyAutoDetectBanner";
import { CurrencyToggle } from "@/components/CurrencyToggle";
import { DualPrice } from "@/components/DualPrice";
import { ExchangeRateNote } from "@/components/ExchangeRateNote";
import { useCurrency } from "@/src/lib/currencyContext";
import {
  addToWatchlist,
  isOnWatchlist,
  loadWatchlist,
} from "@/lib/watchlist";
import {
  BRICKLINK_REGION_LABELS,
  brickLinkSealedDiffersFromEstimate,
  type BrickLinkPriceBand,
  type BrickLinkPricesResponse,
  type BrickLinkRegion,
} from "@/lib/bricklink-prices-client";

import { useRouter } from "next/navigation";
import { hasVerifiedPrice, isVintageSet, MIN_SALES_FOR_PRICE } from "@/lib/price-confidence";
import { averageListedPriceAud, ebayRegionForCurrency, listingsForCondition, type EbaySaleListing } from "@/lib/ebay-sales";

const BL_REGION_KEY = "bv_bricklink_region";

function loadBrickLinkRegion(): BrickLinkRegion {
  try {
    const saved = localStorage.getItem(BL_REGION_KEY);
    if (saved && saved in BRICKLINK_REGION_LABELS) return saved as BrickLinkRegion;
  } catch {}
  return "world";
}

function conditionLabel(condition: PortfolioCondition) {
  if (condition === "damaged-box") return "Damaged box";
  return condition.charAt(0).toUpperCase() + condition.slice(1);
}

function ResultsContent() {
  const { user } = useUser();
  const searchParams = useSearchParams();
  const setParam = searchParams.get("set") ?? "";
  const conditionParam = searchParams.get("condition") ?? "sealed";
  // "pick=1" = chosen with the Sealed/Used switcher below, so don't override it
  const conditionPicked = searchParams.get("pick") === "1";
  const router = useRouter();
  const fromBrowse = searchParams.get("from") === "browse";
  const browseTheme = searchParams.get("theme") ?? "";

  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [setNotFound, setSetNotFound] = useState(false);
  const [listings, setListings] = useState<ListingFormatsResponse | null>(
    null,
  );
  const [listingTab, setListingTab] = useState<"marketplace" | "ebay">(
    "marketplace",
  );
  const [listingLoading, setListingLoading] = useState(false);
  const [listingError, setListingError] = useState("");
  const [onWatchlist, setOnWatchlist] = useState(false);
  const [justAddedWatchlist, setJustAddedWatchlist] = useState(false);
  const [listingCopyFeedback, setListingCopyFeedback] = useState<
    "marketplace" | "ebay" | ""
  >("");
  const [listingShareFeedback, setListingShareFeedback] = useState<{
    tab: "marketplace" | "ebay";
    message: string;
  } | null>(null);
  const [analysisShareFeedback, setAnalysisShareFeedback] = useState("");
  const [bricklinkData, setBricklinkData] =
    useState<BrickLinkPricesResponse | null>(null);
  const [bricklinkLoading, setBricklinkLoading] = useState(true);
  // Copies of this set already in the user's portfolio (analysis only loads
  // in the browser, so reading localStorage here is safe); bumped after adding
  const [portfolioVersion, setPortfolioVersion] = useState(0);
  const ownedSetNumber = analysis?.set.number;
  const ownedCount = useMemo(
    () =>
      ownedSetNumber
        ? (getPortfolioItem(loadPortfolio(), ownedSetNumber)?.quantity ?? 0)
        : 0,
    // portfolioVersion re-reads after an add
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ownedSetNumber, portfolioVersion],
  );
  const [blRegion, setBlRegion] = useState<BrickLinkRegion>("world");

  useEffect(() => {
    setBlRegion(loadBrickLinkRegion());
  }, []);

  function chooseBrickLinkRegion(region: BrickLinkRegion) {
    setBlRegion(region);
    try {
      localStorage.setItem(BL_REGION_KEY, region);
    } catch {}
  }
  const [priceSource, setPriceSource] = useState<"bricklink" | "ebay">("bricklink");
  const [ebayListings, setEbayListings] = useState<EbaySaleListing[] | null>(null);
  const [ebayLoading, setEbayLoading] = useState(false);
  const { formatPrice, currency } = useCurrency();
  const ebayRegion = ebayRegionForCurrency(currency);

  const fetchAnalysis = useCallback(async () => {
    if (!setParam) {
      setError("No set number provided.");
      setLoading(false);
      return;
    }

    setLoading(true);
    setError("");
    setSetNotFound(false);
    setListings(null);

    try {
      const res = await fetch(
        `/api/sets?set=${encodeURIComponent(setParam)}&condition=${encodeURIComponent(conditionParam)}`,
      );
      const data = await res.json();
      if (!res.ok) {
        if (res.status === 404) {
          setSetNotFound(true);
          setError("");
        } else {
          setError(data.error ?? "Could not analyse this set.");
          setSetNotFound(false);
        }
        setAnalysis(null);
        return;
      }
      setAnalysis(data.analysis);
      setSetNotFound(false);
      void hapticImpact("medium");
      posthog.capture("set_analysed", {
        setNumber: data.analysis.set.number,
        recommendation: data.analysis.recommendation,
      });
    } catch {
      setError("Failed to load analysis. Please try again.");
      setSetNotFound(false);
      setAnalysis(null);
    } finally {
      setLoading(false);
    }
  }, [setParam, conditionParam]);

  // Vintage sets: show used values unless the user picked sealed on this page
  useEffect(() => {
    if (!analysis || conditionPicked || conditionParam !== "sealed") return;
    if (!isVintageSet(analysis.set)) return;
    const params = new URLSearchParams(searchParams.toString());
    params.set("condition", "complete");
    router.replace(`/results?${params.toString()}`);
  }, [analysis, conditionPicked, conditionParam, router, searchParams]);

  useEffect(() => {
    fetchAnalysis();
  }, [fetchAnalysis]);

  useEffect(() => {
    if (!analysis) return;
    setOnWatchlist(isOnWatchlist(loadWatchlist(), analysis.set.number));
    setJustAddedWatchlist(false);
  }, [analysis]);

  useEffect(() => {
    if (!analysis?.set.number) {
      setBricklinkData(null);
      setBricklinkLoading(false);
      return;
    }

    setBricklinkLoading(true);
    fetch(
      `/api/bricklink-prices?setNumber=${encodeURIComponent(analysis.set.number)}&region=${blRegion}`,
    )
      .then((r) => r.json())
      .then((data) => {
        setBricklinkData(data);
        setBricklinkLoading(false);
      })
      .catch(() => setBricklinkLoading(false));
  }, [analysis?.set.number, blRegion]);

  function handleAddToWatchlist() {
    if (!analysis || onWatchlist) return;

    const watchlistItem = {
      setNumber: analysis.set.number,
      name: analysis.set.name,
      theme: analysis.set.theme,
      recommendation: analysis.recommendation,
      recommendationAtAdd: analysis.recommendation,
      estimatedValue: analysis.estimatedValue,
      dateAdded: new Date().toISOString(),
      retiredAtAdd: isSetRetired(analysis.set) ? true : false,
      retiringSoonAtAdd: isSetRetiringSoon(analysis.set),
    };

    addToWatchlist(watchlistItem);
    void hapticImpact("light");

    if (user?.id) {
      fetch("/api/watchlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(watchlistItem),
      }).catch((err) => {
        console.error("Watchlist Supabase error:", err);
      });
    }

    setOnWatchlist(true);
    setJustAddedWatchlist(true);
  }

  async function generateListing() {
    posthog.capture("feature_used", { feature: "listing-generator" });
    if (!analysis) return;

    void hapticImpact("medium");
    setListingLoading(true);
    setListingError("");
    setListings(null);

    try {
      const res = await fetch("/api/listing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          setNumber: analysis.set.number,
          setName: analysis.set.name,
          theme: analysis.set.theme,
          year: analysis.set.year,
          pieces: analysis.set.pieces,
          condition: analysis.condition,
          estimatedValue: analysis.estimatedValue,
          recommendedListPrice: analysis.recommendedListPrice,
          recommendation: analysis.recommendation,
          reasoning: analysis.reasoning,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setListingError(data.error ?? "Failed to generate listing.");
        return;
      }
      if (!isListingFormatsResponse(data)) {
        setListingError("Unexpected listing format from server.");
        return;
      }
      setListings(data);
      setListingTab("marketplace");
    } catch {
      setListingError("Failed to generate listing. Please try again.");
    } finally {
      setListingLoading(false);
    }
  }

  async function handleShareListing(tab: "marketplace" | "ebay") {
    if (!analysis || !listings) return;

    const listingText = getListingTextForTab(listings, tab);
    const title = `LEGO ${analysis.set.number} ${analysis.set.name} — ${conditionLabel(analysis.condition)}`;

    const result = await shareWithNativeOrClipboard({
      title,
      text: listingText,
      url: window.location.href,
      clipboardText: listingText,
    });

    if (result === "cancelled") return;

    recordListingShare(
      analysis.set.number,
      tab === "ebay" ? "ebay" : "marketplace",
    );

    setListingShareFeedback({
      tab,
      message:
        result === "shared"
          ? "Shared! ✓"
          : "Copied! Paste into your listing platform.",
    });
    window.setTimeout(() => setListingShareFeedback(null), 2000);
  }

  async function handleShareActiveListing() {
    await handleShareListing(listingTab);
  }

  async function handleShareAnalysis() {
    if (!analysis) return;

    const url = window.location.href;
    const text = `Check out this LEGO set analysis on BrickValue: ${url}`;

    const result = await shareWithNativeOrClipboard({
      title: `LEGO ${analysis.set.number} ${analysis.set.name}`,
      text,
      url,
    });

    if (result === "cancelled") return;

    recordListingShare(analysis.set.number, "analysis");

    setAnalysisShareFeedback(
      result === "shared" ? "Shared! ✓" : "Link copied!",
    );
    window.setTimeout(() => setAnalysisShareFeedback(""), 2000);
  }

  function copyListingText(tab: "marketplace" | "ebay") {
    if (!listings) return;
    const text = listingTextForTab(listings, tab);
    void navigator.clipboard.writeText(text).then(() => {
      setListingCopyFeedback(tab);
      window.setTimeout(() => setListingCopyFeedback(""), 2000);
    }).catch(() => {
      setListingCopyFeedback("");
    });
  }

  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center py-24">
        <p className="text-zinc-500">Analysing set…</p>
      </div>
    );
  }

  if (setNotFound) {
    return <SetNotFoundExperience setNumber={setParam} />;
  }

  if (error || !analysis) {
    return (
      <div className="page-main mx-auto max-w-2xl px-4 py-16 sm:px-6">
        <div className="rounded-2xl border border-zinc-800 bg-zinc-900/50 p-8 text-center">
          <p className="text-[#f59e0b]">{error || "Something went wrong."}</p>
          <Link
            href="/"
            className="mt-6 inline-block text-[#f2cd00] hover:underline"
          >
            ← Back to search
          </Link>
        </div>
      </div>
    );
  }

  const isRetired = isSetRetired(analysis.set);
  const isRetiringSoon = isSetRetiringSoon(analysis.set);
  const currentYear = new Date().getFullYear();
  const retirementYear = estimateRetirementYear(analysis.set);
  const showScarcity = isRetired || isRetiringSoon;
  const retirementUplift = analysis.roiPercent;
  const retirementMultiplier = (
    analysis.estimatedValue / analysis.set.msrp
  ).toFixed(1);

  const isSealedView =
    analysis.condition === "sealed" || analysis.condition === "damaged-box";
  const selectedBand = isSealedView ? bricklinkData?.sealed : bricklinkData?.used;
  // eBay average from listings in the condition being viewed only
  const ebayAvgPrice = ebayListings
    ? averageListedPriceAud(listingsForCondition(ebayListings, isSealedView))
    : null;
  const hasSales = (b?: BrickLinkPriceBand | null) =>
    b?.avgPrice != null && (b.qtySold ?? 0) >= MIN_SALES_FOR_PRICE;
  const catalogueVerified = hasVerifiedPrice(analysis.set);
  const selectedHasSales = hasSales(selectedBand);
  // Sealed has too few sales but used sells: value from used sales (labelled)
  const usedFallback =
    isSealedView && !selectedHasSales && hasSales(bricklinkData?.used);
  // No usable sales at all: current BrickLink asking prices (labelled), only
  // instead of an unverified estimate
  const listingsBand =
    !selectedHasSales && !usedFallback && !catalogueVerified
      ? (selectedBand?.listings ?? (isSealedView ? bricklinkData?.used?.listings : null))
      : null;
  const listingsFallback =
    listingsBand?.avgPrice != null && (listingsBand.qtySold ?? 0) > 0;
  const brickLinkBand = usedFallback
    ? bricklinkData?.used
    : listingsFallback
      ? listingsBand
      : selectedBand;
  const brickLinkAvgPrice =
    brickLinkBand?.avgPrice != null ? Number(brickLinkBand.avgPrice) : null;
  const liveHasSales = selectedHasSales || usedFallback;

  // Real sales (or labelled fallbacks) always beat an unverified estimate; a
  // region the user picked always wins; otherwise worldwide only overrides a big gap
  const useLiveBrickLinkPrice =
    brickLinkAvgPrice != null &&
    ((!catalogueVerified && (liveHasSales || listingsFallback)) ||
      usedFallback ||
      (blRegion !== "world" && !brickLinkBand?.fallback) ||
      brickLinkSealedDiffersFromEstimate(
        brickLinkAvgPrice,
        analysis.estimatedValue,
        35,
      ));

  // BrickLink down or refusing: not the same as "no sales"
  const brickLinkUnavailable =
    !bricklinkLoading && (bricklinkData == null || brickLinkBand?.ok === false);

  // Unverified estimate and no recent sales: say so instead of showing a number
  const checkingPrice = !catalogueVerified && bricklinkLoading && priceSource !== "ebay";
  const noPriceData =
    !catalogueVerified &&
    !bricklinkLoading &&
    !brickLinkUnavailable &&
    !liveHasSales &&
    !listingsFallback &&
    !(priceSource === "ebay" && ebayAvgPrice != null);
  // No recommendation unless it's based on sales for the condition shown
  const hideRecommendation =
    noPriceData || (!catalogueVerified && !selectedHasSales);

  async function handlePriceSourceToggle(source: "bricklink" | "ebay") {
    setPriceSource(source);
    if (source === "ebay" && ebayListings === null && !ebayLoading) {
      setEbayLoading(true);
      try {
        if (!analysis) return;
        const res = await fetch(`/api/ebay-sales?setNumber=${encodeURIComponent(analysis.set.number)}&region=${ebayRegion}`);
        const data = await res.json();
        setEbayListings(data.listings ?? []);
      } catch {}
      setEbayLoading(false);
    }
  }

  const activePrice =
    priceSource === "ebay" && ebayAvgPrice != null
      ? ebayAvgPrice
      : useLiveBrickLinkPrice
      ? brickLinkAvgPrice!
      : analysis.estimatedValue;

  const displayEstimatedValue = activePrice;
  const displayRecommendedListPrice =
    priceSource === "ebay" && ebayAvgPrice != null
      ? Math.round(ebayAvgPrice * 1.08)
      : useLiveBrickLinkPrice
      ? Math.round(brickLinkAvgPrice! * 1.08)
      : analysis.recommendedListPrice;

  return (
    <div className="page-main mx-auto w-full max-w-2xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        {fromBrowse && browseTheme ? (
          <Link
            href={`/browse?theme=${encodeURIComponent(browseTheme)}`}
            className="text-sm text-zinc-500 transition hover:text-[#f2cd00]"
          >
            ← Back to Browse
          </Link>
        ) : (
          <Link
            href="/"
            className="text-sm text-zinc-500 transition hover:text-[#f2cd00]"
          >
            ← New search
          </Link>
        )}
        <CurrencyToggle className="self-start sm:self-auto" />
      </div>

      <CurrencyAutoDetectBanner />

      <div
        className={`mt-6 rounded-2xl border p-6 transition-colors ${
          isRetired
            ? "border-red-900/50 bg-red-950/20 shadow-[0_0_32px_-8px_rgba(153,27,27,0.35)]"
            : isRetiringSoon
              ? "border-[#f59e0b]/40 bg-[#f59e0b]/[0.06] shadow-[0_0_32px_-8px_rgba(245,158,11,0.25)]"
              : "border-zinc-800 bg-zinc-900/50"
        }`}
      >
        <SetImage
          setNumber={analysis.set.number}
          setName={analysis.set.name}
          variant="hero"
        />

        {showScarcity && (
          <div className="mb-5">
            <SetScarcityBadge set={analysis.set} size="large" />
          </div>
        )}

        <p className="text-sm font-medium text-zinc-500">
          #{analysis.set.number} · {analysis.set.theme} · {analysis.set.year}
        </p>
        <h1 className="mt-1 text-2xl font-bold text-white sm:text-3xl">
          {analysis.set.name}
        </h1>
        <button
          type="button"
          onClick={() => void handleShareAnalysis()}
          className="touch-target mt-2 inline-flex items-center gap-1.5 text-sm font-medium text-zinc-400 transition hover:text-[#f59e0b]"
        >
          <span aria-hidden>↗</span>
          <span className="transition-opacity duration-200">
            {analysisShareFeedback || "Share Analysis ↗"}
          </span>
        </button>
        <p className="mt-2 text-zinc-400">
          {analysis.set.pieces.toLocaleString()} pieces ·{" "}
          {conditionLabel(analysis.condition)} condition
          {isRetired && (
            <span className="ml-2 font-medium text-red-400">
              · No longer in production
            </span>
          )}
          {isRetiringSoon && (
            <span className="ml-2 font-medium text-[#f59e0b]">
              · Expected to retire {retirementYear <= currentYear ? "this year" : `in ${retirementYear}`}
            </span>
          )}
        </p>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          {(["sealed", "complete"] as const).map((c) => {
            const params = new URLSearchParams(searchParams.toString());
            params.set("condition", c);
            params.set("pick", "1");
            const active = isSealedView ? c === "sealed" : analysis.condition === c;
            return (
              <Link
                key={c}
                href={`/results?${params.toString()}`}
                replace
                className={`rounded-full px-3 py-1 text-xs font-medium transition ${
                  active ? "bg-amber-500 text-black" : "bg-white/5 text-zinc-400 hover:text-white"
                }`}
              >
                {c === "sealed" ? "Sealed" : "Used (complete)"}
              </Link>
            );
          })}
          {isVintageSet(analysis.set) && !conditionPicked && analysis.condition === "complete" && (
            <span className="text-xs text-zinc-500">
              Older sets are mostly traded used, so we show used values
            </span>
          )}
        </div>

        <div className="mt-5 flex items-center gap-2">
          <span className="text-xs text-zinc-500">Price source:</span>
          <div className="flex rounded-lg border border-white/10 bg-white/5 p-0.5">
            <button
              onClick={() => handlePriceSourceToggle("bricklink")}
              className={`rounded-md px-3 py-1 text-xs font-medium transition ${priceSource === "bricklink" ? "bg-amber-500 text-black" : "text-zinc-400 hover:text-white"}`}
            >
              BrickLink
            </button>
            <button
              onClick={() => handlePriceSourceToggle("ebay")}
              className={`rounded-md px-3 py-1 text-xs font-medium transition ${priceSource === "ebay" ? "bg-amber-500 text-black" : "text-zinc-400 hover:text-white"}`}
            >
              {ebayLoading ? "Loading…" : "eBay"}
            </button>
          </div>
        </div>
        {priceSource === "ebay" && ebayListings && ebayAvgPrice == null && (
          <p className="mt-2 text-xs text-zinc-500">
            No {isSealedView ? "new" : "used"} listings on eBay {ebayRegion} right now, so this shows BrickLink.
          </p>
        )}

        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
          {noPriceData || checkingPrice ? (
            <div className="sm:col-span-2">
              <StatCard label="Estimated value">
                <p className="text-lg font-bold text-white">
                  {checkingPrice ? "Checking recent sales…" : "Not enough recent sales to value this set"}
                </p>
                {noPriceData && (
                  <p className="mt-2 text-sm text-white/50">
                    There are fewer than {MIN_SALES_FOR_PRICE} BrickLink sales in the last 6 months, so we
                    can&apos;t give a reliable price. Vintage and rare sets often sell too rarely to
                    value automatically. Check recent sold listings before buying or selling.
                  </p>
                )}
              </StatCard>
            </div>
          ) : (
          <>
          <StatCard
            label={
              priceSource === "ebay" && ebayAvgPrice != null
                ? `eBay avg price (${isSealedView ? "new" : "used"})`
                : useLiveBrickLinkPrice && listingsFallback
                  ? "BrickLink asking price"
                  : useLiveBrickLinkPrice
                    ? "BrickLink market value"
                    : "Estimated value"
            }
          >
            <DualPrice audAmount={displayEstimatedValue} size="lg" />
            <p className="mt-1 text-xs text-white/40">
              {priceSource === "ebay" && ebayAvgPrice != null
                ? "Active listings · asking price"
                : useLiveBrickLinkPrice && usedFallback
                  ? "Based on used sales. Not enough sealed sales."
                  : useLiveBrickLinkPrice && listingsFallback
                    ? "Current asking prices on BrickLink, not sales. Too few recent sales."
                    : useLiveBrickLinkPrice || catalogueVerified
                  ? "Avg sold price · BrickLink"
                  : brickLinkUnavailable
                    ? "Estimate · BrickLink isn't responding right now, so this isn't based on recent sales"
                    : "Estimate · not based on recent sales"}
            </p>
          </StatCard>
          <StatCard label="Recommended list price" highlight>
            <DualPrice
              audAmount={displayRecommendedListPrice}
              size="lg"
              className="[&_p:first-child]:text-[#f2cd00]"
            />
            {useLiveBrickLinkPrice && (
              <p className="mt-2 text-xs text-white/40">
                {listingsFallback ? "Based on current BrickLink listings" : "Based on recent BrickLink sales"}
                {blRegion !== "world" && !brickLinkBand?.fallback
                  ? ` · ${BRICKLINK_REGION_LABELS[blRegion]}`
                  : ""}
              </p>
            )}
          </StatCard>
          </>
          )}
        </div>

        {/* Shortcuts for owners: the add form and listing generator are far down the page */}
        <div className="mt-4 grid grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() =>
              document.getElementById("add-to-portfolio")?.scrollIntoView({ behavior: "smooth", block: "start" })
            }
            className="touch-target rounded-xl bg-[#f59e0b] py-3 text-sm font-semibold text-zinc-900 transition hover:bg-[#fbbf24]"
          >
            + Add to portfolio
          </button>
          <button
            type="button"
            onClick={() =>
              document.getElementById("listing")?.scrollIntoView({ behavior: "smooth", block: "start" })
            }
            className="touch-target rounded-xl border border-white/15 bg-white/[0.03] py-3 text-sm font-semibold text-white transition hover:border-[#f59e0b]/40 hover:bg-white/[0.06]"
          >
            Generate listing
          </button>
        </div>
        {ownedCount > 0 && (
          <p className="mt-2 text-xs text-emerald-400">
            ✓ In your portfolio: {ownedCount} {ownedCount === 1 ? "copy" : "copies"} ·{" "}
            <Link href="/portfolio" className="underline hover:text-emerald-300">
              View portfolio
            </Link>
          </p>
        )}

        <div className="mt-5 flex flex-col gap-3">
          <Link
            href={buildCompareHref({
              setA: analysis.set.number,
              condA:
                analysis.condition === "damaged-box"
                  ? "sealed"
                  : analysis.condition,
            })}
            className="touch-target flex w-full items-center justify-center gap-2 rounded-xl border border-white/15 bg-white/[0.03] py-3.5 text-sm font-semibold text-white transition hover:border-[#f59e0b]/40 hover:bg-white/[0.06]"
          >
            Compare with another set →
          </Link>
          {!noPriceData && (
          <Link
            href={buildProfitCalculatorHref({
              set: analysis.set.number,
              sellPrice: displayRecommendedListPrice,
              buyPrice: displayEstimatedValue,
              condition: analysis.condition,
            })}
            className="touch-target flex w-full items-center justify-center gap-2 rounded-xl border border-[#f59e0b]/40 bg-[#f59e0b]/10 py-3.5 text-sm font-semibold text-[#fbbf24] transition hover:border-[#f59e0b] hover:bg-[#f59e0b]/20"
          >
            Calculate profit →
          </Link>
          )}
        </div>

        <ExchangeRateNote />

        <DataFreshnessRow
          setNumber={analysis.set.number}
          lastUpdated={analysis.set.priceUpdated ?? analysis.set.lastUpdated ?? DEFAULT_LAST_UPDATED}
          dataSource={
            analysis.set.priceSource?.startsWith("BrickLink sold")
              ? analysis.set.priceSource
              : catalogueVerified
                ? DEFAULT_DATA_SOURCE
                : "Estimate, not based on recent sales"
          }
        />
      </div>

      {showScarcity && (
        <div
          className={`mt-6 rounded-2xl border p-6 ${
            isRetired
              ? "border-red-900/40 bg-red-950/20"
              : "border-[#f59e0b]/30 bg-[#f59e0b]/[0.04]"
          }`}
        >
          <h2
            className={`text-lg font-bold ${
              isRetired ? "text-red-400" : "text-[#fbbf24]"
            }`}
          >
            Scarcity Insight
          </h2>
          <p className="mt-3 text-sm leading-relaxed text-zinc-400">
            {isRetired
              ? "This set is no longer in production. Retired sets typically appreciate 20–60% in the first 3 years. Scarcity increases over time as stock depletes."
              : `This set is expected to retire ${retirementYear <= currentYear ? "later this year" : `in ${retirementYear}`}. Buying now and holding through retirement is a proven LEGO investment strategy. Post-retirement premiums typically begin within 3–6 months.`}
          </p>
          {isRetired && (
            <div className="mt-5 rounded-xl border border-red-900/30 bg-zinc-950/60 p-4">
              <p className="text-xs font-semibold uppercase tracking-wider text-red-400">
                Retirement Bonus
              </p>
              <p className="mt-2 text-2xl font-bold text-white">
                +{retirementUplift}%{" "}
                <span className="text-base font-normal text-zinc-400">
                  vs RRP ({formatPrice(analysis.set.msrp)})
                </span>
              </p>
              <p className="mt-1 text-sm text-zinc-500">
                {conditionLabel(analysis.condition)} condition:{" "}
                {formatPrice(analysis.estimatedValue)} estimated (
                {retirementMultiplier}× retail)
              </p>
              <div className="mt-3 h-2 overflow-hidden rounded-full bg-zinc-800">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-red-700 to-red-500"
                  style={{
                    width: `${Math.min(100, Math.max(8, retirementUplift))}%`,
                  }}
                />
              </div>
            </div>
          )}
        </div>
      )}

      {hideRecommendation ? (
        <div className="mt-4 rounded-2xl border border-white/10 bg-white/[0.03] p-4">
          <p className="text-sm font-bold text-white">No SELL / HOLD recommendation</p>
          <p className="mt-1 text-sm text-white/50">
            {noPriceData
              ? "We only recommend when there's enough recent sales data. For this set there isn't yet."
              : "BrickLink isn't responding right now, so we can't check recent sales for this set. Try again later."}
          </p>
        </div>
      ) : (
        <RecommendationInsightPanel analysis={analysis} />
      )}
      <RetirementImpactSection analysis={analysis} />

      <div className="mt-4">
        <Link
          href={buildPortfolioFitHref({
            set: analysis.set.number,
            condition: analysis.condition as Condition,
          })}
          className="touch-target inline-flex w-full items-center justify-center rounded-xl border border-[#f59e0b]/40 bg-[#f59e0b]/10 py-3 text-sm font-semibold text-[#fbbf24] transition hover:bg-[#f59e0b]/15 sm:w-auto sm:px-6"
        >
          Check Portfolio Fit →
        </Link>
      </div>

      <MarketSalesContextPanel analysis={analysis} />

      <div className="mt-4 rounded-2xl border border-white/10 bg-white/[0.03] p-4">
        <div className="mb-3 flex items-center gap-2">
          <span className="text-sm font-bold text-white">
            BrickLink Sold Prices
          </span>
          <span className="text-xs text-white/40">· Completed sales · AUD</span>
        </div>

        <div className="mb-3 flex flex-wrap gap-1.5">
          {(Object.keys(BRICKLINK_REGION_LABELS) as BrickLinkRegion[]).map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => chooseBrickLinkRegion(r)}
              className={`rounded-full px-2.5 py-1 text-xs font-medium transition ${
                blRegion === r
                  ? "bg-amber-500 text-black"
                  : "bg-white/5 text-zinc-400 hover:text-white"
              }`}
            >
              {BRICKLINK_REGION_LABELS[r]}
            </button>
          ))}
        </div>

        {bricklinkLoading && (
          <p className="text-xs text-white/40">Loading BrickLink data...</p>
        )}

        {!bricklinkLoading && !bricklinkData && (
          <p className="text-xs text-white/40">
            BrickLink isn&apos;t responding right now. Try again later.
          </p>
        )}

        {!bricklinkLoading && bricklinkData && (
          <div className="space-y-2">
            {(bricklinkData.sealed?.qtySold ?? 0) === 0 && bricklinkData.sealed?.listings?.avgPrice && (
              <div className="text-xs text-white/40">
                Sealed (New): no sales in the last 6 months ·{" "}
                {bricklinkData.sealed.listings.qtySold} listed, asking avg ${bricklinkData.sealed.listings.avgPrice} AUD
              </div>
            )}

            {(bricklinkData.sealed?.qtySold ?? 0) > 0 && bricklinkData.sealed?.avgPrice && (
              <div className="flex items-center justify-between">
                <div>
                  <span className="text-xs text-white/50">Sealed (New)</span>
                  <div className="text-sm font-bold text-amber-400">
                    Avg ${bricklinkData.sealed.avgPrice} AUD
                  </div>
                  <div className="text-xs text-white/40">
                    Range ${bricklinkData.sealed.minPrice}–$
                    {bricklinkData.sealed.maxPrice} ·{" "}
                    {bricklinkData.sealed.qtySold} sold
                  </div>
                  {bricklinkData.sealed.fallback && (
                    <div className="text-xs text-white/40">
                      Too few sales in this region · showing worldwide
                    </div>
                  )}
                </div>
              </div>
            )}

            {(bricklinkData.used?.qtySold ?? 0) === 0 && bricklinkData.used?.listings?.avgPrice && (
              <div className="text-xs text-white/40">
                Used: no sales in the last 6 months ·{" "}
                {bricklinkData.used.listings.qtySold} listed, asking avg ${bricklinkData.used.listings.avgPrice} AUD
              </div>
            )}

            {(bricklinkData.used?.qtySold ?? 0) > 0 && bricklinkData.used?.avgPrice && (
              <div className="mt-2 flex items-center justify-between border-t border-white/5 pt-2">
                <div>
                  <span className="text-xs text-white/50">Used</span>
                  <div className="text-sm font-bold text-white/70">
                    Avg ${bricklinkData.used.avgPrice} AUD
                  </div>
                  <div className="text-xs text-white/40">
                    Range ${bricklinkData.used.minPrice}–$
                    {bricklinkData.used.maxPrice} · {bricklinkData.used.qtySold}{" "}
                    sold
                  </div>
                  {bricklinkData.used.fallback && (
                    <div className="text-xs text-white/40">
                      Too few sales in this region · showing worldwide
                    </div>
                  )}
                </div>
              </div>
            )}

            {!bricklinkData.sealed?.qtySold &&
              !bricklinkData.used?.qtySold &&
              !bricklinkData.sealed?.listings?.avgPrice &&
              !bricklinkData.used?.listings?.avgPrice && (
              <p className="text-xs text-white/40">
                {bricklinkData.sealed?.ok === false || bricklinkData.used?.ok === false
                  ? "BrickLink isn't responding right now. Try again later."
                  : "No recent BrickLink sales data for this set"}
              </p>
            )}
          </div>
        )}

        <p className="mt-3 text-xs text-white/20">
          Source: BrickLink sold listings, last 6 months · prices in AUD
        </p>
      </div>

      <OpportunityScorePanel analysis={analysis} />

      <PriceTargetResultsPanel analysis={analysis} />

      <div className="mt-4">
        <Link
          href={buildSimulatorHref({
            setA: analysis.set.number,
            condA: analysis.condition === "complete" ? "complete" : "sealed",
            single: true,
            invested: analysis.estimatedValue,
          })}
          className="touch-target inline-flex w-full items-center justify-center rounded-xl border border-[#f59e0b]/40 bg-[#f59e0b]/10 py-3 text-sm font-semibold text-[#fbbf24] transition hover:bg-[#f59e0b]/15 sm:w-auto sm:px-6"
        >
          Simulate this investment →
        </Link>
      </div>
      <div className="mt-3">
        <Link
          href={buildBenchmarkHref({
            set: analysis.set.number,
            condition: analysis.condition === "complete" ? "complete" : "sealed",
            invested: 1000,
            from: 2020,
          })}
          className="touch-target inline-flex w-full items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/10 py-3 text-sm font-semibold text-emerald-300 transition hover:bg-emerald-500/15 sm:w-auto sm:px-6"
        >
          Compare vs benchmarks →
        </Link>
      </div>
      <div className="mt-3">
        <Link
          href="/risk-reward"
          className="touch-target inline-flex w-full items-center justify-center rounded-xl border border-white/15 py-3 text-sm font-semibold text-zinc-300 transition hover:border-[#f59e0b]/40 hover:text-white sm:w-auto sm:px-6"
        >
          See Risk vs Reward position →
        </Link>
      </div>

      <RecommendationHistoryPanel analysis={analysis} />

      <div
        id="add-to-portfolio"
        className="mt-6 scroll-mt-24 rounded-2xl border border-zinc-800 bg-zinc-900/50 p-6"
      >
        <PortfolioAddFlow
          analysis={analysis}
          onAdded={() => {
            void hapticSuccess();
            setPortfolioVersion((v) => v + 1);
            posthog.capture("set_added_to_portfolio", { source: "set_page" });
          }}
        />
      </div>

      <div className="mt-4 rounded-2xl border border-zinc-800 bg-zinc-900/50 p-6">
        {onWatchlist ? (
          <div className="flex flex-col items-center gap-2 sm:flex-row sm:justify-between">
            <span className="w-full rounded-xl border border-zinc-600 bg-zinc-950/60 py-3 text-center text-sm font-semibold text-zinc-300 sm:flex-1">
              {justAddedWatchlist ? "✓ Added to Watch List" : "✓ On Watch List"}
            </span>
            <Link
              href="/watchlist"
              className="text-sm text-zinc-400 transition hover:text-white hover:underline"
            >
              View Watch List →
            </Link>
          </div>
        ) : (
          <button
            type="button"
            onClick={handleAddToWatchlist}
            className="touch-target w-full rounded-xl border border-zinc-500 bg-transparent py-3.5 text-sm font-semibold text-white transition hover:border-white hover:bg-zinc-800/80"
          >
            Add to Watch List
          </button>
        )}
      </div>

      <button
        id="listing"
        type="button"
        onClick={generateListing}
        disabled={listingLoading}
        className="touch-target mt-8 w-full scroll-mt-24 rounded-xl border border-zinc-700 bg-zinc-900 py-3.5 font-medium text-white transition hover:border-[#f2cd00] hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {listingLoading ? "Generating listing with Claude…" : "Generate marketplace listing"}
      </button>

      {listingError && (
        <p className="mt-4 text-sm text-[#d01012]" role="alert">
          {listingError}
        </p>
      )}

      {listings && (
        <div className="mt-6 rounded-2xl border border-zinc-800 bg-zinc-950 p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <h2 className="font-semibold text-white">Marketplace listing</h2>
              <button
                type="button"
                onClick={() => void handleShareActiveListing()}
                className="touch-target flex h-9 w-9 items-center justify-center rounded-lg border border-white/10 bg-white/5 text-sm text-white transition hover:border-[#f59e0b]/40 hover:text-[#f59e0b]"
                aria-label="Share current listing"
                title="Share listing"
              >
                <span aria-hidden>↗</span>
              </button>
            </div>
            <div
              className="flex rounded-lg border border-white/10 p-0.5"
              role="tablist"
              aria-label="Listing format"
            >
              <button
                type="button"
                role="tab"
                aria-selected={listingTab === "marketplace"}
                onClick={() => setListingTab("marketplace")}
                className={`touch-target rounded-md px-3 py-1.5 text-sm font-medium transition ${
                  listingTab === "marketplace"
                    ? "bg-[#f59e0b] text-zinc-900"
                    : "bg-white/20 text-zinc-300 hover:text-white"
                }`}
              >
                Facebook Marketplace
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={listingTab === "ebay"}
                onClick={() => setListingTab("ebay")}
                className={`touch-target rounded-md px-3 py-1.5 text-sm font-medium transition ${
                  listingTab === "ebay"
                    ? "bg-[#f59e0b] text-zinc-900"
                    : "bg-white/20 text-zinc-300 hover:text-white"
                }`}
              >
                eBay
              </button>
            </div>
          </div>

          {listingTab === "marketplace" ? (
            <ListingFormatPanel
              title={listings.marketplace.title}
              description={listings.marketplace.description}
            />
          ) : (
            <ListingFormatPanel
              title={listings.ebay.title}
              description={listings.ebay.description}
            />
          )}

          <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => copyListingText(listingTab)}
              className="touch-target min-w-[5.5rem] flex-1 rounded-xl border border-white/10 bg-white/5 px-4 py-3 text-sm font-semibold text-white transition hover:border-[#f59e0b]/40 sm:flex-none sm:min-w-0"
            >
              <span className="transition-opacity duration-200">
                {listingCopyFeedback === listingTab ? "Copied!" : "Copy All"}
              </span>
            </button>
            <button
              type="button"
              onClick={() => void handleShareListing(listingTab)}
              className="touch-target min-w-[5.5rem] flex-1 rounded-xl border border-white/10 bg-white/5 px-4 py-3 text-sm font-semibold text-white transition hover:border-[#f59e0b]/40 sm:flex-none sm:min-w-0"
            >
              <span className="transition-opacity duration-200">
                {listingShareFeedback?.tab === listingTab
                  ? listingShareFeedback.message
                  : (
                      <>
                        Share <span aria-hidden>↗</span>
                      </>
                    )}
              </span>
            </button>
          </div>

          <button
            type="button"
            onClick={() => void generateListing()}
            disabled={listingLoading}
            className="touch-target mt-5 w-full rounded-xl border border-zinc-700 bg-zinc-900 py-2.5 text-sm font-medium text-zinc-300 transition hover:border-[#f59e0b]/50 hover:text-white disabled:opacity-50"
          >
            {listingLoading ? "Regenerating…" : "Regenerate listings"}
          </button>
        </div>
      )}

      <SimilarSetsSection setNumber={analysis.set.number} />
    </div>
  );
}

function RetirementImpactSection({ analysis }: { analysis: Analysis }) {
  const [currentYear, setCurrentYear] = useState(2026);

  useEffect(() => {
    setCurrentYear(new Date().getFullYear());
  }, []);

  const fmt = (n: number) =>
    new Intl.NumberFormat("en-AU", {
      style: "currency",
      currency: "AUD",
      maximumFractionDigits: 0,
    }).format(n);
  const retirementYear = estimateRetirementYear(analysis.set);
  const sim = simulateInvestmentFromSet(analysis.set, {
    initialInvestment: analysis.set.msrp,
    startYear: Math.max(2015, Math.min(retirementYear - 2, analysis.set.year)),
    condition: analysis.condition === "complete" ? "complete" : "sealed",
  });
  const impact = sim ? getRetirementImpactMetrics(sim) : null;
  const projectedAtRetirement =
    analysis.set.retired || analysis.set.retiringSoon
      ? impact?.estimatedRetirementValue ?? analysis.estimatedValue
      : projectValueYearsAheadFromSet(
          analysis.set,
          analysis.condition === "complete" ? "complete" : "sealed",
          analysis.estimatedValue,
          Math.max(1, retirementYear - currentYear),
        );
  const projected2YPost =
    analysis.set.retired
      ? impact?.estimatedTwoYearsPostValue ?? analysis.estimatedValue
      : projectValueYearsAheadFromSet(
          analysis.set,
          analysis.condition === "complete" ? "complete" : "sealed",
          analysis.estimatedValue,
          Math.max(2, retirementYear - currentYear + 2),
        );

  const isRetired = analysis.set.retired === true;
  const isRetiringSoon = analysis.set.retiringSoon === true && !isRetired;
  const isActive = !isRetired && !isRetiringSoon;
  const probability = isActive
    ? retirementProbabilityForActive(analysis.set.year)
    : null;

  return (
    <div
      className={`mt-5 rounded-2xl border p-5 ${
        isRetired
          ? "border-emerald-500/30 bg-emerald-500/5"
          : isRetiringSoon
            ? "border-amber-500/30 bg-amber-500/5"
            : "border-zinc-700 bg-zinc-900/50"
      }`}
    >
      <h3 className="text-sm font-bold uppercase tracking-wide text-[#f59e0b]">
        Retirement Impact
      </h3>
      {isRetired && impact && (
        <div className="mt-3 space-y-1.5 text-sm text-zinc-300">
          <p>This set retired in approximately {retirementYear}.</p>
          <p>Estimated retirement spike: +{impact.retirementSpikePercent}%.</p>
          <p>
            Post-retirement appreciation: ~{impact.postRetirementAvgPercent}% per year since retirement.
          </p>
          <p>
            Estimated holding premium vs pre-retirement sale: +{fmt(impact.holdingPremiumDollars)} (+{impact.holdingPremiumPercent}%).
          </p>
          <p className="mt-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-emerald-200">
            ✦ You are in the post-retirement appreciation window
          </p>
        </div>
      )}
      {isRetiringSoon && (
        <div className="mt-3 space-y-1.5 text-sm text-zinc-300">
          <p>This set is approaching retirement.</p>
          <p>Based on historical patterns, retirement could add +25-40% in year one.</p>
          <p>Estimated value at retirement: ~{fmt(projectedAtRetirement)} AUD.</p>
          <p>Estimated value 2 years post-retirement: ~{fmt(projected2YPost)} AUD.</p>
          <p className="mt-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-amber-200">
            ⚠️ Pre-retirement window — historically the best time to accumulate
          </p>
        </div>
      )}
      {isActive && (
        <div className="mt-3 space-y-1.5 text-sm text-zinc-300">
          <p>This set is currently in production.</p>
          <p>Retirement typically triggers a 25-35% value increase for sets in this theme.</p>
          <p>
            Based on release year {analysis.set.year}, retirement could be{" "}
            {Math.max(0, retirementYear - currentYear)} years away.
          </p>
          {probability && (
            <p className="mt-1">
              Retirement Probability:{" "}
              <span className={`font-semibold ${probability.colorClass}`}>
                {probability.label}
              </span>{" "}
              ({probability.reason}) · Estimated window: {probability.window}
            </p>
          )}
          <p className="mt-2 rounded-lg border border-zinc-600 bg-zinc-800/30 px-3 py-2 text-zinc-300">
            Monitor retirement announcements for this set
          </p>
        </div>
      )}
    </div>
  );
}

function ListingFormatPanel({
  title,
  description,
}: {
  title: string;
  description: string;
}) {
  return (
    <div className="mt-4 space-y-4">
      <div>
        <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">
          Title
        </p>
        <p className="mt-1 text-base font-semibold text-white">{title}</p>
      </div>
      <div className="border-t border-white/10 pt-4">
        <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">
          Description
        </p>
        <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed text-white/80">
          {description}
        </p>
      </div>
    </div>
  );
}

function StatCard({
  label,
  highlight,
  children,
}: {
  label: string;
  highlight?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={`rounded-2xl border p-5 ${
        highlight
          ? "border-[#f2cd00]/40 bg-[#f2cd00]/5"
          : "border-zinc-800 bg-zinc-900/50"
      }`}
    >
      <p className="text-sm text-zinc-500">{label}</p>
      <div className="mt-2">{children}</div>
    </div>
  );
}

export default function ResultsPage() {
  return (
    <div className="flex min-h-full flex-col">
      <AppHeader title="Analysis results" subtitle="Set valuation and recommendations" />

      <Suspense
        fallback={
          <div className="flex flex-1 items-center justify-center py-24">
            <p className="text-zinc-500">Loading…</p>
          </div>
        }
      >
        <ResultsContent />
      </Suspense>
    </div>
  );
}
