"use client";

import { useMemo, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import type { AgentPassportView } from "@/app/dashboard/agents/[id]/passport-data";
import type { AuthMethod, LogEntry } from "@/lib/log";
import { createPassportSigil, passportIdForDisplay } from "@/lib/passport-art";
import { budgetMeterView } from "@/lib/budget-meter";
import { ScopeEditor } from "./ScopeEditor";
import { FallbackEditor } from "./FallbackEditor";
import { CapabilityHistory } from "./CapabilityHistory";
import { DirectAgentIdentity } from "./DirectAgentIdentity";
import { StatusPill, type StatusType } from "./StatusPill";
import styles from "./AgentPassport.module.css";
import { useDashboardTime } from "@/components/dashboard/DashboardTime";
import { CALL_OUTCOME, callOutcome } from "@/lib/call-outcome";
import { ProviderMark } from "./ProviderMark";
import { modelShortName, providerDisplayName } from "@/lib/model-display";

const SVG_SIZE = 960;
const EXPORT_SCALE = 2;

// This card paints an SVG that is exported as an image, so every colour has to be
// a real value — a CSS custom property does not survive the export. That is why
// the accent is duplicated here rather than read from var(--pc-brand).
//
// Hosted surfaces stay neutral regardless of account accent; Core keeps its palette.

const NEUTRALS = {
  sky: {
    ink: "#0b0e0f",
    panel: "#111517",
    panelHigh: "#181d20",
    paper: "#ebf1f4",
    muted: "#939ba0",
    quiet: "#656d71",
    line: "#343c41",
  },
} as const;

const ACCENT_INK = {
  sky: "#4ab7f3",
} as const;

// Export-safe counterparts of --pc-petal-dark / --pc-petal-mid / --pc-brand.
// Green is the existing token triple byte-for-byte. The other rows hold the
// petals' saturation and lightness while moving only their hue to the accent.
const PETALS = {
  sky: {
    dark: "#337fa9",
    mid: "#3b95c6",
    light: "#4ab7f3",
  },
} as const;

export type PassportAccent = keyof typeof NEUTRALS;

const DEFAULT_ACCENT: PassportAccent = "sky";

// The mark in the passport's header, centred at (62, 54).
// A statement-level helper so the two trees can differ by whole return statements.
function PassportMark({ petals }: { petals: (typeof PETALS)[PassportAccent] }) {
  // The mirror keeps the passport it always had: the three-petal mark.
  return (
    <g transform="translate(44.6 36) scale(0.6)">
      <path
        d="M29 57C25 47 12 36 10 20 8 9 14 3 19 6c6 4 7 20 9 33 1 8 1 13 1 18Z"
        fill={petals.dark}
      />
      <path
        d="M29 57c-2-12-5-29-3-43 1-8 4-13 7-12 4 1 5 8 3 19-2 13-5 26-7 36Z"
        fill={petals.light}
      />
      <path
        d="M29 57c4-10 14-21 19-37 3-10-2-17-7-14-6 4-8 20-10 33-1 8-2 13-2 18Z"
        fill={petals.mid}
      />
    </g>
  );
}

function PassportBacklight() {
  return <circle cx="62" cy="54" r="18" fill={PETALS[DEFAULT_ACCENT].light} opacity="0.14" />;
}

/** Semantic states never follow the accent — a warning is amber in every theme. */
function paletteFor(accent: PassportAccent = DEFAULT_ACCENT) {
  return {
    ...NEUTRALS[accent],
    signal: ACCENT_INK[accent],
    petals: PETALS[accent],
    warning: "#f59e0b",
    danger: "#ef4444",
    info: "#22d3ee",
  } as const;
}

function passportTypography() {
  const legacy = "ui-monospace, SFMono-Regular, Menlo, monospace";
  return { heading: legacy, body: legacy, data: legacy, headingWeight: undefined, dataWeight: undefined };
}
const TYPE = passportTypography();

function cleanedText(value: string, maxLength: number): string {
  const safe = value
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "")
    .trim();
  const chars = Array.from(safe);
  return chars.length > maxLength ? `${chars.slice(0, maxLength - 1).join("")}…` : safe;
}

// Conservative monospace advances: ASCII fits within 0.65em in both DM Mono
// and Courier; reserve a full em for other code points and the ellipsis.
function scopeAdvance(char: string, fontSize: number, spacing: number): number {
  return fontSize * (char.charCodeAt(0) < 128 ? 0.65 : 1) + spacing;
}

function scopeTextWidth(text: string, fontSize: number, spacing = 0): number {
  return Array.from(text).reduce((sum, char) => sum + scopeAdvance(char, fontSize, spacing), 0);
}

function scopeText(value: string, fontSize: number, spacing = 0): string {
  const safe = cleanedText(value, Number.MAX_SAFE_INTEGER);
  const chars = Array.from(safe);
  const advance = (char: string) => scopeAdvance(char, fontSize, spacing);
  const width = scopeTextWidth(safe, fontSize, spacing);
  if (width <= 248) return safe;
  let used = advance("…");
  let preview = "";
  for (const char of chars) {
    if (used + advance(char) > 248) break;
    preview += char;
    used += advance(char);
  }
  return `${preview}…`;
}

function machineText(value: string, maxLength: number): string {
  const ascii = cleanedText(value, maxLength * 2)
    .normalize("NFKD")
    .replace(/[^\x20-\x7e]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "<")
    .replace(/<+/g, "<");
  return ascii.slice(0, maxLength).padEnd(maxLength, "<");
}

function formatUsdFromMicrocents(value: number): string {
  const dollars = value / 100_000_000;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: dollars > 0 && dollars < 0.01 ? 4 : 2,
    maximumFractionDigits: dollars > 0 && dollars < 0.01 ? 4 : 2,
  }).format(dollars);
}

function formatUsdFromCents(value: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value / 100);
}

function lifecycleColor(status: string, accent: PassportAccent): string {
  const PALETTE = paletteFor(accent);
  if (status === "active") {
    return PALETTE.signal;
  }
  if (status === "suspended") return PALETTE.warning;
  return PALETTE.danger;
}

function lifecycleClasses(status: string): string {
  if (status === "active") return "border-success/40 bg-success/10 text-success";
  if (status === "suspended") return "border-warning/40 bg-warning/10 text-warning";
  return "border-danger/40 bg-danger/10 text-danger";
}

// The words come from lib/call-outcome.ts — a Record over LogEntry["status"],
// so a new audit status fails to compile there — shared with the board, the
// drawer and the status pill. This file used to carry its own copy, which is
// how "Scope violation" here and "NO VISA" on the board named one refusal.

function verdictLabel(status: string): string {
  return (
    CALL_OUTCOME[status as LogEntry["status"]]?.label ??
    `Unknown · ${cleanedText(status, 28) || "unlabelled"}`
  );
}

function recordedAuthenticationLabel(method: AuthMethod): string {
  if (method === "passport_proof_per_request") {
    return "Passport proof verified for this request";
  }
  if (method === "passport") return "Passport visa accepted as a bearer credential";
  return "Direct Agent Key accepted as a bearer credential";
}

function slug(value: string): string {
  return (
    value
      .normalize("NFKD")
      .replace(/[^\x20-\x7e]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "agent"
  );
}

function BudgetGauge({
  x,
  y,
  label,
  value,
  percent,
  unlimited,
  accent,
}: {
  x: number;
  y: number;
  label: string;
  value: string;
  percent: number;
  unlimited: boolean;
  accent: PassportAccent;
}) {
  const PALETTE = paletteFor(accent);
  const width = 370;
  const fill = Math.max(0, Math.min(100, percent));
  const { tone } = budgetMeterView(percent, unlimited ? null : 100);
  // Literal counterpart of --pc-calm: standalone SVG/PNG exports cannot read CSS tokens.
  const meterColor = tone === "calm" ? "#8b93d9" : tone === "warning" ? PALETTE.warning : PALETTE.muted;
  return (
    <g>
      <text
        x={x}
        y={y}
        fill={PALETTE.muted}
        fontFamily={TYPE.heading}
        fontSize="15"
        fontWeight={TYPE.headingWeight ?? 700}
        letterSpacing="1.6"
      >
        {label}
      </text>
      <text
        x={x}
        y={y + 29}
        fill={PALETTE.paper}
        fontFamily={TYPE.data}
        fontSize="18"
        fontWeight={TYPE.dataWeight ?? 700}
      >
        {unlimited ? "UNLIMITED" : value}
      </text>
      {unlimited ? null : (
        <>
          <rect x={x} y={y + 43} width={width} height="10" rx="5" fill={PALETTE.line} />
          <rect
            x={x}
            y={y + 43}
            width={(width * fill) / 100}
            height="10"
            rx="5"
            fill={meterColor}
          />
          <text
            x={x + width}
            y={y + 29}
            textAnchor="end"
            fill={meterColor}
            fontFamily={TYPE.data}
            fontSize="15"
            fontWeight={TYPE.dataWeight ?? 700}
          >
            {Math.round(percent)}%
          </text>
        </>
      )}
    </g>
  );
}

function PassportSvg({
  passport,
  showFullId,
  svgRef,
  accent,
}: {
  passport: AgentPassportView;
  showFullId: boolean;
  svgRef: React.RefObject<SVGSVGElement>;
  accent: PassportAccent;
}) {
  const PALETTE = paletteFor(accent);
  const { format } = useDashboardTime();
  const sigil = useMemo(
    () => createPassportSigil(passport.agent.passportId),
    [passport.agent.passportId]
  );
  const displayedId = passportIdForDisplay(passport.agent.passportId, showFullId);
  const holder = cleanedText(passport.agent.name, 26) || "Unnamed agent";
  const status = cleanedText(passport.agent.status, 18).toUpperCase();
  const visas = passport.visas.slice(0, 3);
  const stamps = passport.providerStamps.slice(0, 4);
  const machineId = showFullId
    ? machineText(passport.agent.passportId, 46)
    : `${machineText(passport.agent.passportId.slice(0, 8), 8)}<REDACTED<<<<<<<<<<<<<<<<<<<`;
  const machineStrip = `PCAI<${machineText(holder, 24)}<<${machineId}`;
  const tokenValue =
    passport.budgets.tokens.capTokens == null
      ? "UNLIMITED"
      : `${passport.budgets.tokens.spentTokens.toLocaleString("en-US")} / ${passport.budgets.tokens.capTokens.toLocaleString("en-US")} TOKENS`;
  const costValue =
    passport.budgets.cost.capCents == null
      ? "UNLIMITED"
      : `${formatUsdFromMicrocents(passport.budgets.cost.spentMicrocents)} / ${formatUsdFromCents(passport.budgets.cost.capCents)}`;

  return (
    <svg
      ref={svgRef}
      data-passport-svg="export"
      className="block h-auto w-full"
      viewBox={`0 0 ${SVG_SIZE} ${SVG_SIZE}`}
      role="img"
      aria-labelledby="passport-svg-title passport-svg-description"
      xmlns="http://www.w3.org/2000/svg"
    >
      <title id="passport-svg-title">{`Agent passport for ${holder}`}</title>
      <desc id="passport-svg-description">
        Registry identity, scoped visas, recorded provider entries, and reconciled budgets.
      </desc>

      <rect width={SVG_SIZE} height={SVG_SIZE} rx="28" fill={PALETTE.ink} />
      <rect
        x="12"
        y="12"
        width="936"
        height="936"
        rx="20"
        fill="none"
        stroke={PALETTE.line}
        strokeWidth="2"
      />
      <path d="M36 96H924" stroke={PALETTE.line} strokeWidth="2" />
      <PassportBacklight />
      <PassportMark petals={PALETTE.petals} />
      <text
        x="92"
        y="50"
        fill={PALETTE.paper}
        fontFamily={TYPE.heading}
        fontSize="23"
        fontWeight={TYPE.headingWeight ?? 800}
        letterSpacing="-0.6"
      >
        PASSCONTROL
      </text>
      <text
        x="92"
        y="72"
        fill={PALETTE.muted}
        fontFamily={TYPE.body}
        fontSize="13"
        fontWeight={TYPE.headingWeight ?? 700}
        letterSpacing="2.2"
      >
        AGENT IDENTITY DOCUMENT
      </text>
      <text
        x="902"
        y="59"
        textAnchor="end"
        fill={PALETTE.petals.light}
        fontFamily={TYPE.heading}
        fontSize="16"
        fontWeight={TYPE.headingWeight ?? 800}
        letterSpacing="1.8"
      >
        WORK-VISA CONTROL
      </text>

      <rect x="46" y="126" width="284" height="284" rx="18" fill={sigil.background} />
      <rect
        x="55"
        y="135"
        width="266"
        height="266"
        rx="13"
        fill="none"
        stroke={sigil.accent}
        strokeWidth="2"
        opacity="0.55"
      />
      <circle cx="188" cy="268" r="104" fill={sigil.accent} opacity="0.08" />
      {sigil.cells.map((cell, index) => (
        <rect
          key={`${cell.x}-${cell.y}-${index}`}
          x={78 + cell.x * 32}
          y={158 + cell.y * 32}
          width="27"
          height="27"
          rx={(cell.x + cell.y + index) % 3 === 0 ? 13.5 : 6}
          fill={(cell.x + cell.y) % 3 === 0 ? sigil.accent : sigil.foreground}
          opacity={(cell.x + cell.y) % 4 === 0 ? 0.78 : 1}
        />
      ))}
      <text
        x="188"
        y="440"
        textAnchor="middle"
        fill={PALETTE.muted}
        fontFamily={TYPE.heading}
        fontSize="13"
        fontWeight={TYPE.headingWeight ?? 700}
        letterSpacing="1.8"
      >
        ED25519 HOLDER SIGIL
      </text>

      <text
        x="382"
        y="143"
        fill={PALETTE.muted}
        fontFamily={TYPE.heading}
        fontSize="14"
        fontWeight={TYPE.headingWeight ?? 700}
        letterSpacing="1.8"
      >
        HOLDER
      </text>
      <text
        x="382"
        y="184"
        fill={PALETTE.paper}
        fontFamily={TYPE.data}
        fontSize="32"
        fontWeight={TYPE.dataWeight ?? 800}
      >
        {holder}
      </text>
      <path d="M382 204H914" stroke={PALETTE.line} />

      <text
        x="382"
        y="237"
        fill={PALETTE.muted}
        fontFamily={TYPE.heading}
        fontSize="14"
        fontWeight={TYPE.headingWeight ?? 700}
        letterSpacing="1.8"
      >
        PASSPORT ID · PUBLIC KEY
      </text>
      <text
        x="382"
        y="275"
        fill={PALETTE.paper}
        fontFamily={TYPE.data}
        fontSize={showFullId ? "17" : "28"}
        fontWeight={TYPE.dataWeight ?? 700}
        letterSpacing={showFullId ? "0.2" : "1.2"}
      >
        {displayedId}
      </text>
      <path d="M382 295H914" stroke={PALETTE.line} />

      <text
        x="382"
        y="328"
        fill={PALETTE.muted}
        fontFamily={TYPE.heading}
        fontSize="14"
        fontWeight={TYPE.headingWeight ?? 700}
        letterSpacing="1.8"
      >
        REGISTRY STATUS
      </text>
      <circle cx="394" cy="363" r="7" fill={lifecycleColor(passport.agent.status, accent)} />
      <text
        x="412"
        y="370"
        fill={lifecycleColor(passport.agent.status, accent)}
        fontFamily={TYPE.data}
        fontSize="22"
        fontWeight={TYPE.dataWeight ?? 800}
        letterSpacing="1.2"
      >
        {status}
      </text>
      <text
        x="650"
        y="328"
        fill={PALETTE.muted}
        fontFamily={TYPE.heading}
        fontSize="14"
        fontWeight={TYPE.headingWeight ?? 700}
        letterSpacing="1.8"
      >
        ISSUED
      </text>
      <text
        x="650"
        y="370"
        fill={PALETTE.paper}
        fontFamily={TYPE.data}
        fontSize="20"
        fontWeight={TYPE.dataWeight ?? 700}
      >
        {format(passport.agent.issuedAt, "date")}
      </text>
      <text
        x="382"
        y="404"
        fill={PALETTE.muted}
        fontFamily={TYPE.heading}
        fontSize="14"
        fontWeight={TYPE.headingWeight ?? 700}
        letterSpacing="1.8"
      >
        LAST AUTHENTICATED
      </text>
      <text
        x="650"
        y="404"
        fill={PALETTE.muted}
        fontFamily={TYPE.heading}
        fontSize="14"
        fontWeight={TYPE.headingWeight ?? 700}
        letterSpacing="1.8"
      >
        DOCUMENT CLASS
      </text>
      <text
        x="382"
        y="438"
        fill={PALETTE.paper}
        fontFamily={TYPE.data}
        fontSize="18"
        fontWeight={TYPE.dataWeight ?? 700}
      >
        {format(passport.agent.lastEntryAt)}
      </text>
      <text
        x="650"
        y="438"
        fill={PALETTE.paper}
        fontFamily={TYPE.data}
        fontSize="18"
        fontWeight={TYPE.dataWeight ?? 700}
      >
        PC / NON-HUMAN IDENTITY
      </text>

      <path d="M46 477H914" stroke={PALETTE.line} strokeWidth="2" />
      <BudgetGauge
        accent={accent}
        x={72}
        y={510}
        label="TOKEN CAP · CUMULATIVE"
        value={tokenValue}
        percent={passport.budgets.tokens.percentUsed}
        unlimited={passport.budgets.tokens.unlimited}
      />
      <BudgetGauge
        accent={accent}
        x={520}
        y={510}
        label="COST CAP · CUMULATIVE"
        value={costValue}
        percent={passport.budgets.cost.percentUsed}
        unlimited={passport.budgets.cost.unlimited}
      />

      <text
        x="46"
        y="608"
        fill={PALETTE.muted}
        fontFamily={TYPE.heading}
        fontSize="14"
        fontWeight={TYPE.headingWeight ?? 700}
        letterSpacing="1.8"
      >
        VISAS · ALLOWED SCOPES
      </text>
      {visas.length === 0 ? (
        <text
          x="46"
          y="652"
          fill={PALETTE.warning}
          fontFamily={TYPE.data}
          fontSize="18"
          fontWeight={TYPE.dataWeight ?? 700}
        >
          NO SCOPES — THIS PASSPORT CAN REACH NOTHING
        </text>
      ) : (
        visas.map((visa, index) => {
          const x = 46 + index * 300;
          const providerPreview = scopeText(visa.provider.toUpperCase(), 17, 0.8);
          const modelPreview = scopeText(visa.models.join(" · ") || "No models", 13);
          return (
            <g key={`${visa.provider}-${index}`}>
              <title>{`${visa.provider}: ${visa.models.join(" · ") || "No models"}`}</title>
              <rect
                x={x}
                y="626"
                width="280"
                height="73"
                rx="10"
                fill={PALETTE.panelHigh}
                stroke={PALETTE.line}
              />
              <text
                x={x + 16}
                y="653"
                textLength={scopeTextWidth(providerPreview, 17, 0.8)}
                lengthAdjust="spacingAndGlyphs"
                fill={PALETTE.signal}
                fontFamily={TYPE.data}
                fontSize="17"
                fontWeight={TYPE.dataWeight ?? 800}
                letterSpacing="0.8"
              >
                {providerPreview}
              </text>
              <text
                x={x + 16}
                y="681"
                textLength={scopeTextWidth(modelPreview, 13)}
                lengthAdjust="spacingAndGlyphs"
                fill={PALETTE.muted}
                fontFamily={TYPE.data}
                fontSize="13"
                fontWeight={TYPE.dataWeight ?? 600}
              >
                {modelPreview}
              </text>
            </g>
          );
        })
      )}
      {passport.visas.length > 3 ? (
        <text
          x="914"
          y="608"
          textAnchor="end"
          fill={PALETTE.muted}
          fontFamily={TYPE.data}
          fontSize="13"
        >
          +{passport.visas.length - 3} MORE
        </text>
      ) : null}

      <text
        x="46"
        y="747"
        fill={PALETTE.muted}
        fontFamily={TYPE.heading}
        fontSize="14"
        fontWeight={TYPE.headingWeight ?? 700}
        letterSpacing="1.8"
      >
        PROVIDER ENTRY STAMPS · SUCCESSFUL RECORDED CALLS
      </text>
      {stamps.length === 0 ? (
        <text
          x="46"
          y="794"
          fill={PALETTE.muted}
          fontFamily={TYPE.data}
          fontSize="18"
          fontWeight={TYPE.dataWeight ?? 700}
        >
          NO RECORDED ENTRIES
        </text>
      ) : (
        stamps.map((stamp, index) => {
          const x = 46 + index * 216;
          return (
            <g key={`${stamp.provider}-${index}`}>
              <rect
                x={x}
                y="765"
                width="198"
                height="76"
                rx="38"
                fill="none"
                stroke={
                  index % 2 === 0 ? PALETTE.info : PALETTE.signal
                }
                strokeWidth="2"
                opacity="0.76"
              />
              <text
                x={x + 99}
                y="796"
                textAnchor="middle"
                fill={PALETTE.paper}
                fontFamily={TYPE.data}
                fontSize="16"
                fontWeight={TYPE.dataWeight ?? 800}
              >
                {cleanedText(stamp.provider, 18).toUpperCase()}
              </text>
              <text
                x={x + 99}
                y="820"
                textAnchor="middle"
                fill={PALETTE.muted}
                fontFamily={TYPE.data}
                fontSize="13"
                fontWeight={TYPE.dataWeight ?? 700}
              >
                {stamp.recordedCalls.toLocaleString("en-US")} ENTR
                {stamp.recordedCalls === 1 ? "Y" : "IES"}
              </text>
            </g>
          );
        })
      )}
      {passport.providerStamps.length > 4 ? (
        <text
          x="914"
          y="747"
          textAnchor="end"
          fill={PALETTE.muted}
          fontFamily={TYPE.data}
          fontSize="13"
        >
          +{passport.providerStamps.length - 4} MORE
        </text>
      ) : null}

      <rect x="36" y="866" width="888" height="60" rx="6" fill={PALETTE.panelHigh} />
      <text
        x="53"
        y="893"
        fill={PALETTE.petals.light}
        fontFamily={TYPE.data}
        fontSize="15"
        fontWeight={TYPE.dataWeight ?? 700}
        letterSpacing="1.1"
      >
        {machineStrip.slice(0, 84)}
      </text>
      <text
        x="53"
        y="916"
        fill={PALETTE.muted}
        fontFamily={TYPE.data}
        fontSize="13"
        fontWeight={TYPE.dataWeight ?? 700}
        letterSpacing="1.4"
      >
        ED25519&lt;&lt;SCOPED&lt;WORK&lt;VISA&lt;&lt;VERIFY&lt;THEN&lt;FORWARD&lt;&lt;&lt;
      </text>
    </svg>
  );
}

function MobilePassportCard({
  passport,
  showFullId,
  accent,
}: {
  passport: AgentPassportView;
  showFullId: boolean;
  accent: PassportAccent;
}) {
  const { format } = useDashboardTime();
  const sigil = useMemo(
    () => createPassportSigil(passport.agent.passportId),
    [passport.agent.passportId]
  );
  const displayedId = passportIdForDisplay(passport.agent.passportId, showFullId);
  const tokenLimit =
    passport.budgets.tokens.capTokens == null
      ? "unlimited"
      : `${passport.budgets.tokens.spentTokens.toLocaleString("en-US")} / ${passport.budgets.tokens.capTokens.toLocaleString("en-US")} tokens`;
  const costLimit =
    passport.budgets.cost.capCents == null
      ? "unlimited"
      : `${formatUsdFromMicrocents(passport.budgets.cost.spentMicrocents)} / ${formatUsdFromCents(passport.budgets.cost.capCents)}`;

  return (
    <div
      data-passport-mobile="true"
      className={`${styles.mobileCard} gap-4 rounded-2xl border border-border bg-[#0b0f0d] p-4`}
    >
      <div className="flex items-center justify-between gap-3 border-b border-border pb-3">
        <div className="flex items-center gap-3">
          <div>
            <p className="m-0 text-sm font-extrabold tracking-tight text-foreground"
            >PASSCONTROL</p>
            <p className="mt-1 text-[0.65rem] font-bold uppercase tracking-[0.16em] text-muted-foreground">
              Agent identity document
            </p>
          </div>
        </div>
        <span className="text-[0.65rem] font-bold uppercase tracking-[0.12em] text-primary">
          Work-visa control
        </span>
      </div>

      <div className={styles.identityGrid}>
        <svg
          className="h-auto w-full rounded-xl"
          viewBox="0 0 112 112"
          role="img"
          aria-label="Deterministic holder sigil"
          xmlns="http://www.w3.org/2000/svg"
        >
          <rect width="112" height="112" rx="12" fill={sigil.background} />
          {sigil.cells.map((cell, index) => (
            <rect
              key={`${cell.x}-${cell.y}-${index}`}
              x={10 + cell.x * 13}
              y={10 + cell.y * 13}
              width="11"
              height="11"
              rx={(cell.x + cell.y + index) % 3 === 0 ? 5.5 : 2.5}
              fill={(cell.x + cell.y) % 3 === 0 ? sigil.accent : sigil.foreground}
            />
          ))}
        </svg>
        <div className="min-w-0">
          <p className="m-0 text-[0.65rem] font-bold uppercase tracking-[0.14em] text-muted-foreground">
            Holder
          </p>
          <p className="mt-1 break-words text-base font-extrabold leading-5 text-foreground">
            {cleanedText(passport.agent.name, 80) || "Unnamed agent"}
          </p>
          <span
            className={`mt-3 inline-flex rounded-full border px-2 py-1 text-[0.65rem] font-bold uppercase ${lifecycleClasses(
              passport.agent.status
            )}`}
          >
            Registry · {cleanedText(passport.agent.status, 20)}
          </span>
        </div>
      </div>

      <dl className="m-0 grid gap-3 text-xs">
        <div>
          <dt className="font-bold uppercase tracking-[0.12em] text-muted-foreground">
            Passport ID · public key
          </dt>
          <dd className="mt-1 break-all text-sm font-bold text-foreground">{displayedId}</dd>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <dt className="font-bold uppercase tracking-[0.12em] text-muted-foreground">Issued</dt>
            <dd className="mt-1 text-foreground">{format(passport.agent.issuedAt, "date")}</dd>
          </div>
          <div>
            <dt className="font-bold uppercase tracking-[0.12em] text-muted-foreground">
              Last authenticated
            </dt>
            <dd className="mt-1 text-foreground">
              {format(passport.agent.lastEntryAt)}
            </dd>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3 border-t border-border pt-3">
          <div>
            <dt className="font-bold uppercase tracking-[0.12em] text-muted-foreground">
              Token limit
            </dt>
            <dd className="mt-1 break-words text-foreground">{tokenLimit}</dd>
          </div>
          <div>
            <dt className="font-bold uppercase tracking-[0.12em] text-muted-foreground">
              Cost limit
            </dt>
            <dd className="mt-1 break-words text-foreground">{costLimit}</dd>
          </div>
        </div>
      </dl>

      <div className="rounded-lg bg-secondary/70 px-3 py-2">
        <p className="m-0 break-all text-[0.62rem] font-bold leading-4 tracking-[0.08em] text-primary"
        >
          PCAI&lt;{machineText(passport.agent.name, 18)}&lt;&lt;
          {showFullId
            ? machineText(passport.agent.passportId, 46)
            : `${machineText(passport.agent.passportId.slice(0, 8), 8)}<REDACTED`}
        </p>
      </div>
    </div>
  );
}

/**
 * Worded off the MODE, never off "is a proof being sent" — the same rule the
 * owner binding follows for tier over kind. `observe` is the one that has to be
 * unambiguous: a proof is being checked and it is deciding nothing, so a reader
 * must not come away thinking the agent is protected.
 */
const ASSURANCE_HEADLINE: Record<string, string> = {
  off: "Passport visa bearer access",
  observe: "Passport proof observed, not required",
  required: "Passport proof required on every request",
};

const ASSURANCE_DETAIL: Record<string, string> = {
  off: "Future passport calls need the work-visa only; no fresh passport signature is required per request.",
  observe:
    "Proofs are being checked and recorded so you can see whether requiring them would break anything. Nothing is refused: a call with a missing or bad proof still goes through, and its receipt still says bearer access.",
  required:
    "Future passport calls must prove possession of this passport\u2019s private key, bound to the exact visa, method, and path.",
};

const SCOPE_PREVIEW_LIMIT = 6;
const STAMP_PREVIEW_LIMIT = 6;
const VERDICT_PREVIEW_LIMIT = 5;

/** Prepare a standalone image without relying on the page's next/font CSS. */
export function preparePassportSvgForExport(source: SVGSVGElement): SVGSVGElement {
  const clone = source.cloneNode(true) as SVGSVGElement;
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.setAttribute("width", String(SVG_SIZE));
  clone.setAttribute("height", String(SVG_SIZE));
  return clone;
}

export type AgentPassportPart = "all" | "hold" | "failover" | "watch" | "prove" | "identity" | "records";

export function AgentPassport({
  passport,
  userId,
  visaTtlSeconds,
  accent = DEFAULT_ACCENT,
  services = [],
  part = "all",
}: {
  passport: AgentPassportView;
  userId?: string;
  /**
   * Services this agent has rules for, by label ("GitHub"). With no model scope
   * such an agent still reaches something, so the empty card must not say
   * "nothing".
   */
  services?: readonly string[];
  // Passed in rather than read here: this is a client component and the TTL
  // comes from a server-side env var. See ScopeEditor for why it is never typed
  // as a literal.
  visaTtlSeconds: number;
  // Which accent the exported card is painted in. Server-supplied for the same
  // reason as the TTL: the choice lives in a cookie this component cannot read,
  // and reading it after mount would repaint the card in front of the operator.
  // Omitted on a deployment with one accent, which is every self-hosted one.
  accent?: PassportAccent;
  /** Render only one 2.0 verb slice on the agent page, or "all" by default. */
  part?: AgentPassportPart;
}) {
  const { format } = useDashboardTime();
  const svgRef = useRef<SVGSVGElement>(null);
  const [editingScopes, setEditingScopes] = useState(false);
  const [editingFallbacks, setEditingFallbacks] = useState(false);
  const [showFullId, setShowFullId] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [downloadState, setDownloadState] = useState<
    "idle" | "working" | "complete" | "failed"
  >("idle");
  const [actionMessage, setActionMessage] = useState("");

  const copyPassportId = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard API unavailable");
      await navigator.clipboard.writeText(passport.agent.passportId);
      setCopyState("copied");
      setActionMessage("Full public passport ID copied.");
      window.setTimeout(() => setCopyState("idle"), 1800);
    } catch {
      setCopyState("failed");
      setActionMessage("Copy failed. Your browser may block clipboard access.");
    }
  };

  const downloadPassport = async () => {
    const source = svgRef.current;
    if (!source || downloadState === "working") return;
    setDownloadState("working");
    setActionMessage("Preparing PNG…");

    let sourceUrl: string | null = null;
    try {
      const clone = preparePassportSvgForExport(source);
      const serialized = new XMLSerializer().serializeToString(clone);
      if (!showFullId && serialized.includes(passport.agent.passportId)) {
        throw new Error("Redaction check failed");
      }

      sourceUrl = URL.createObjectURL(
        new Blob([serialized], { type: "image/svg+xml;charset=utf-8" })
      );
      const image = new Image();
      await new Promise<void>((resolve, reject) => {
        image.onload = () => resolve();
        image.onerror = () => reject(new Error("Unable to load passport artwork"));
        image.src = sourceUrl!;
      });

      const canvas = document.createElement("canvas");
      canvas.width = SVG_SIZE * EXPORT_SCALE;
      canvas.height = SVG_SIZE * EXPORT_SCALE;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Canvas is unavailable");
      context.drawImage(image, 0, 0, canvas.width, canvas.height);

      const png = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (blob) => (blob ? resolve(blob) : reject(new Error("PNG encoding failed"))),
          "image/png"
        );
      });
      const pngUrl = URL.createObjectURL(png);
      const anchor = document.createElement("a");
      anchor.href = pngUrl;
      anchor.download = `${slug(passport.agent.name)}-agent-passport${
        showFullId ? "-full-id" : "-redacted"
      }.png`;
      anchor.rel = "noopener";
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(pngUrl), 1000);

      setDownloadState("complete");
      setActionMessage(
        showFullId
          ? "PNG downloaded with the full public passport ID."
          : "Redacted PNG downloaded."
      );
      window.setTimeout(() => setDownloadState("idle"), 1800);
    } catch {
      setDownloadState("failed");
      setActionMessage("PNG export failed. Try again in a modern browser.");
    } finally {
      if (sourceUrl) URL.revokeObjectURL(sourceUrl);
    }
  };

  const showIdentity = part === "all" || part === "prove" || part === "identity";
  const showRecords = part === "all" || part === "prove" || part === "records";
  const showHold = part === "all" || part === "hold";
  const showFailover = part === "all" || part === "failover";
  const showWatch = part === "all" || part === "watch";

  return (
    <>
      {showIdentity ? (
      passport.agent.passportId ? (
      <section className="grid gap-4" aria-labelledby="agent-passport-heading">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div className="min-w-0">
            <h2
              id="agent-passport-heading"
              className="m-0 break-words text-xl font-semibold tracking-tight text-foreground sm:text-2xl"
            >
              {cleanedText(passport.agent.name, 80) || "Unnamed agent"}
            </h2>
            <p className="mt-2 max-w-2xl text-sm leading-6 text-muted-foreground">
              A public-key identity document. Registry status is separate from tenant and
              platform kill-switch state.
            </p>
          </div>

          <div className="flex flex-col gap-3 sm:items-end">
            <div className="flex flex-col gap-2 sm:flex-row">
              <button
                type="button"
                onClick={copyPassportId}
                className="rounded-lg border border-border bg-secondary px-3 py-2 text-sm font-semibold text-foreground transition-colors hover:bg-secondary/80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                {copyState === "copied" ? "Copied" : "Copy full public ID"}
              </button>
              <button
                type="button"
                onClick={downloadPassport}
                disabled={downloadState === "working"}
                className="rounded-lg border border-primary bg-primary px-3 py-2 text-sm font-bold text-primary-foreground transition-colors hover:bg-primary/80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                {downloadState === "working" ? "Preparing PNG…" : "Download as PNG"}
              </button>
            </div>
            <label className="flex max-w-sm cursor-pointer items-start gap-2 text-xs leading-5 text-muted-foreground">
              <input
                type="checkbox"
                checked={showFullId}
                onChange={(event) => setShowFullId(event.target.checked)}
                className="mt-0.5 size-4 shrink-0 accent-primary"
              />
              <span>Include the full public passport ID in the card and exported PNG.</span>
            </label>
          </div>
        </div>

        <p className="sr-only" aria-live="polite">
          {actionMessage}
        </p>
        {copyState === "failed" || downloadState === "failed" ? (
          <p className="m-0 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">
            {actionMessage}
          </p>
        ) : null}

        <div
          data-passport-desktop="true"
          className={`${styles.desktopCard} overflow-hidden rounded-2xl border border-border bg-[#0b0f0d] shadow-2xl shadow-black/30`}
        >
          <PassportSvg passport={passport} showFullId={showFullId} svgRef={svgRef} accent={accent} />
        </div>
        <MobilePassportCard passport={passport} showFullId={showFullId} accent={accent} />
        <dl className="sr-only">
          <dt>Holder</dt>
          <dd>{passport.agent.name}</dd>
          <dt>Public passport ID</dt>
          <dd>{passportIdForDisplay(passport.agent.passportId, showFullId)}</dd>
          <dt>Registry status</dt>
          <dd>{passport.agent.status}</dd>
          <dt>Issued</dt>
          <dd>{format(passport.agent.issuedAt, "date")}</dd>
          <dt>Last authenticated</dt>
          <dd>{format(passport.agent.lastEntryAt)}</dd>
          <dt>Token limit</dt>
          <dd>
            {passport.budgets.tokens.capTokens == null
              ? "unlimited"
              : `${passport.budgets.tokens.spentTokens} of ${passport.budgets.tokens.capTokens} tokens recorded`}
          </dd>
          <dt>Cost limit</dt>
          <dd>
            {passport.budgets.cost.capCents == null
              ? "unlimited"
              : `${formatUsdFromMicrocents(
                  passport.budgets.cost.spentMicrocents
                )} of ${formatUsdFromCents(passport.budgets.cost.capCents)} recorded`}
          </dd>
        </dl>
        <p className="m-0 text-xs leading-5 text-muted-foreground">
          Textual ID redaction does not make the image anonymous: the deterministic holder
          sigil remains a stable fingerprint of the public key.
        </p>
      </section>
      ) : (
        <DirectAgentIdentity passport={passport} userId={userId} />
      )
      ) : null}

      {showIdentity ? (
      <section
        className="grid gap-4 rounded-xl border border-border bg-card p-4 sm:p-6"
        aria-labelledby="authentication-assurance-heading"
      >
        <div>
          <h2 id="authentication-assurance-heading" className="m-0 text-lg font-semibold">
            Configured requirement
          </h2>
        </div>
        <div className="grid gap-3 md:grid-cols-2">
          <div className="rounded-lg border border-border bg-secondary/30 p-4">
            <p className="m-0 text-sm font-bold text-foreground" data-assurance={
              !passport.agent.passportId ? "direct_key" : passport.agent.senderConstraintMode
            }>
              {!passport.agent.passportId
                ? "Direct Agent Key bearer access"
                : ASSURANCE_HEADLINE[passport.agent.senderConstraintMode]}
            </p>
            <p className="mt-2 text-xs leading-5 text-muted-foreground">
              {!passport.agent.passportId
                ? "Direct Agent Keys remain bearer credentials and do not use passport proof."
                : ASSURANCE_DETAIL[passport.agent.senderConstraintMode]}
            </p>
          </div>
          <div className="rounded-lg border border-border bg-secondary/30 p-4">
            <p className="m-0 text-xs font-semibold text-muted-foreground">
              Last recorded enforcement
            </p>
            {passport.lastRecordedAuthentication ? (
              <>
                <p className="mt-2 text-sm font-bold text-foreground">
                  {recordedAuthenticationLabel(passport.lastRecordedAuthentication.method)}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {format(passport.lastRecordedAuthentication.recordedAt)}
                </p>
              </>
            ) : (
              <p className="mt-2 text-sm text-muted-foreground">
                No call with a recorded authentication method yet.
              </p>
            )}
          </div>
        </div>
        <p className="m-0 text-xs leading-5 text-muted-foreground">
          Configuration states what the gateway should require. Only a signed receipt proves what the gateway actually enforced for a particular call.
        </p>
      </section>
      ) : null}

      {showWatch && passport.sourceSignals.length ? (
        <section
          className="grid gap-3 rounded-xl border border-warning/40 bg-warning/10 p-4 sm:p-6"
          aria-labelledby="passport-source-observation-heading"
          data-signal="warning"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="passport-source-observation-heading" className="m-0 text-lg font-semibold text-foreground">
              Possible passport misuse observed
            </h2>
            <span className="rounded-full border border-warning/40 px-2.5 py-0.5 text-xs font-semibold text-warning">
              Observation only
            </span>
          </div>
          <ul className="m-0 grid gap-2 pl-5 text-sm leading-6 text-foreground">
            {passport.sourceSignals.map((signal, index) => (
              <li key={`${signal.observedAt}-${signal.strength}-${index}`}>
                {signal.strength === "strong"
                  ? `Overlapping passport use was observed from ${signal.countries.join(" and ")}. Replicas normally share an egress country, so review this activity.`
                  : `A new passport source appeared in ${signal.countries.join(" and ")} after at least seven days of stable use.`}
                {` ${format(signal.observedAt)}.`}
              </li>
            ))}
          </ul>
          <p className="m-0 text-xs leading-5 text-muted-foreground">
            This detector did not block or suspend the agent. Confirm the activity before taking action.
          </p>
        </section>
      ) : null}

      {showHold ? (
      <section
        id="agent-access"
        className="grid scroll-mt-40 gap-4 rounded-xl border border-border bg-card p-4 sm:p-6"
        aria-labelledby="passport-visas-heading"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            {/* "Visas" names the passport mechanism; a Direct Agent Key agent has
                no visas, only this list of what it may call. */}
            <h2 id="passport-visas-heading" className="m-0 text-lg font-semibold">
              {passport.agent.passportId ? "Visas" : "Allowed models"}
            </h2>
          </div>
          {editingScopes ? null : (
            <button type="button" className="ghost" onClick={() => setEditingScopes(true)}>
              Edit scopes
            </button>
          )}
        </div>
        {editingScopes ? (
          <ScopeEditor
            agentId={passport.agent.id}
            scopes={passport.visas}
            ttlSeconds={visaTtlSeconds}
            hasPassport={Boolean(passport.agent.passportId)}
            onClose={() => setEditingScopes(false)}
          />
        ) : passport.visas.length === 0 && services.length > 0 ? (
          <div className="rounded-lg border border-border bg-secondary/40 p-4" data-scopes="services-only">
            <p className="m-0 font-semibold">No model access.</p>
            <p className="m-0 mt-1 text-sm text-muted-foreground">
              This {passport.agent.passportId ? "passport" : "agent"} reaches only{" "}
              {services.length === 1 ? services[0] : `${services.slice(0, -1).join(", ")} and ${services.at(-1)}`},
              through its service access below. Every model call is refused.
            </p>
          </div>
        ) : passport.visas.length === 0 ? (
          <div className="rounded-lg border border-warning/30 bg-warning/10 p-4" data-scopes="none">
            <p className="m-0 font-semibold text-warning">
              {passport.agent.passportId
                ? "No scopes — this passport can reach nothing."
                : "No scopes — this agent can reach nothing."}
            </p>
          </div>
        ) : (
          (() => {
            const chipClass =
              "inline-block max-w-full min-w-0 truncate rounded-md border border-border bg-secondary/60 px-2 py-0.5 text-xs leading-5 text-foreground not-italic";
            const renderVisaRow = (visa: (typeof passport.visas)[number], key: string) => {
              const visible = visa.models.slice(0, 3);
              const rest = visa.models.slice(3);
              return (
                <li
                  key={key}
                  className="flex min-w-0 flex-col gap-2 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-start sm:gap-4"
                >
                  <span className="inline-flex shrink-0 items-center gap-2 text-xs font-medium text-muted-foreground sm:w-36 sm:pt-0.5">
                    <ProviderMark provider={visa.provider} size={15} decorative />
                    <span className="truncate text-foreground">
                      {cleanedText(providerDisplayName(visa.provider), 40)}
                    </span>
                  </span>
                  {visa.models.length ? (
                    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
                      {visible.map((model, modelIndex) => (
                        <span key={`${model}-${modelIndex}`} title={model} className={chipClass}>
                          {cleanedText(modelShortName(visa.provider, model), 100)}
                        </span>
                      ))}
                      {rest.length > 0 ? (
                        <details className="inline-flex max-w-full min-w-0 flex-wrap items-center gap-1.5">
                          <summary
                            className="inline-flex shrink-0 cursor-pointer list-none items-center rounded-md border border-border bg-background px-2 py-0.5 text-xs leading-5 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden"
                            aria-label={`Show ${rest.length} more ${rest.length === 1 ? "model" : "models"} for ${providerDisplayName(visa.provider)}`}
                          >
                            +{rest.length}
                          </summary>
                          <span className="inline-flex max-w-full min-w-0 flex-wrap items-center gap-1.5">
                            {rest.map((model, modelIndex) => (
                              <span key={`${model}-${modelIndex + 3}`} title={model} className={chipClass}>
                                {cleanedText(modelShortName(visa.provider, model), 100)}
                              </span>
                            ))}
                          </span>
                        </details>
                      ) : null}
                    </div>
                  ) : (
                    <span className="text-xs leading-5 text-muted-foreground">No model patterns</span>
                  )}
                </li>
              );
            };
            return (
              <>
                <ul className="m-0 grid grid-cols-[minmax(0,1fr)] list-none divide-y divide-border p-0">
                  {passport.visas
                    .slice(0, SCOPE_PREVIEW_LIMIT)
                    .map((visa, index) => renderVisaRow(visa, `${visa.provider}-${index}`))}
                </ul>
                {passport.visas.length > SCOPE_PREVIEW_LIMIT ? (
                  <details className="pc-disclosure pc-disclosure--inline">
                    <summary className="pc-disclosure__summary">
                      <span className="pc-disclosure__text">
                        <strong>Show all ({passport.visas.length})</strong>
                      </span>
                      <ChevronDown className="pc-disclosure__chevron" aria-hidden="true" />
                    </summary>
                    <ul className="m-0 grid grid-cols-[minmax(0,1fr)] list-none divide-y divide-border border-t border-border p-0 pt-3">
                      {passport.visas
                        .slice(SCOPE_PREVIEW_LIMIT)
                        .map((visa, index) => renderVisaRow(visa, `${visa.provider}-${index + SCOPE_PREVIEW_LIMIT}`))}
                    </ul>
                  </details>
                ) : null}
              </>
            );
          })()
        )}
      </section>
      ) : null}

      {showFailover ? (
      <section
        className="grid gap-4 rounded-xl border border-border bg-card p-4 sm:p-6"
        aria-labelledby="passport-fallbacks-heading"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 id="passport-fallbacks-heading" className="m-0 text-lg font-semibold">
              Fallback providers
            </h2>
          </div>
          {editingFallbacks ? null : (
            <button type="button" className="ghost" onClick={() => setEditingFallbacks(true)}>
              {passport.fallbacks.length === 0 ? "Set up failover" : "Edit fallbacks"}
            </button>
          )}
        </div>
        {editingFallbacks ? (
          <FallbackEditor
            agentId={passport.agent.id}
            fallbacks={passport.fallbacks}
            scopes={passport.visas}
            onClose={() => setEditingFallbacks(false)}
          />
        ) : passport.fallbacks.length === 0 ? (
          <p className="m-0 text-sm text-muted-foreground">
            None. A call this passport&rsquo;s provider refuses comes straight back to the agent.
          </p>
        ) : (
          <ol className="m-0 grid list-none gap-3 p-0 md:grid-cols-2 xl:grid-cols-3">
            {passport.fallbacks.map((fallback, index) => (
              <li
                key={`${fallback.provider}-${index}`}
                className="min-w-0 rounded-lg border border-border bg-secondary/40 p-4"
              >
                <p className="m-0 text-xs font-semibold text-foreground">
                  {index + 1} · {cleanedText(fallback.provider, 40)}
                </p>
                <p className="mt-2 break-words text-sm leading-6 text-foreground">
                  {cleanedText(fallback.model, 100)}
                </p>
              </li>
            ))}
          </ol>
        )}
      </section>
      ) : null}

      {showRecords ? (
      <>
      <section
        className="grid gap-4 rounded-xl border border-border bg-card p-4 sm:p-6"
        aria-labelledby="passport-history-heading"
      >
        <div>
          <h2 id="passport-history-heading" className="m-0 text-lg font-semibold">
            Amendments
          </h2>
        </div>
        <CapabilityHistory history={passport.history} />
      </section>

      <section className="grid gap-4 rounded-xl border border-border bg-card p-4 sm:p-6">
        <div>
          <h2 className="m-0 text-lg font-semibold">Entry stamps</h2>
        </div>
        {passport.providerStamps.length === 0 ? (
          <p className="m-0 text-sm text-muted-foreground">
            No recorded entries yet. The document is ready for its first admitted call.
          </p>
        ) : (
          <>
            <ul className="m-0 grid list-none gap-3 p-0 md:grid-cols-2 xl:grid-cols-3">
              {passport.providerStamps.slice(0, STAMP_PREVIEW_LIMIT).map((stamp) => (
                <li
                  key={stamp.provider}
                  className="rounded-lg border border-border bg-secondary/30 p-4"
                >
                  <div className="flex items-start justify-between gap-4">
                    <p className="m-0 font-semibold text-foreground">
                      {cleanedText(stamp.provider, 40)}
                    </p>
                    <span className="rounded-full border border-border px-2 py-0.5 text-xs font-semibold tabular-nums text-muted-foreground">
                      {stamp.recordedCalls.toLocaleString("en-US")}
                    </span>
                  </div>
                  <dl className="mt-4 grid gap-2 text-xs">
                    <div className="flex justify-between gap-4">
                      <dt className="text-muted-foreground">First use</dt>
                      <dd className="m-0 text-right text-foreground">
                        {format(stamp.firstSeenAt)}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-4">
                      <dt className="text-muted-foreground">Last use</dt>
                      <dd className="m-0 text-right text-foreground">
                        {format(stamp.lastSeenAt)}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-4">
                      <dt className="text-muted-foreground">Recorded calls</dt>
                      <dd className="m-0 text-right text-foreground">
                        {stamp.recordedCalls.toLocaleString("en-US")}
                      </dd>
                    </div>
                  </dl>
                </li>
              ))}
            </ul>
            {passport.providerStamps.length > STAMP_PREVIEW_LIMIT ? (
              <details className="pc-disclosure pc-disclosure--inline">
                <summary className="pc-disclosure__summary">
                  <span className="pc-disclosure__text">
                    <strong>Show all ({passport.providerStamps.length})</strong>
                  </span>
                  <ChevronDown className="pc-disclosure__chevron" aria-hidden="true" />
                </summary>
                <ul className="m-0 grid list-none gap-3 p-0 md:grid-cols-2 xl:grid-cols-3">
                  {passport.providerStamps.slice(STAMP_PREVIEW_LIMIT).map((stamp) => (
                    <li
                      key={stamp.provider}
                      className="rounded-lg border border-border bg-secondary/30 p-4"
                    >
                      <div className="flex items-start justify-between gap-4">
                        <p className="m-0 font-semibold text-foreground">
                          {cleanedText(stamp.provider, 40)}
                        </p>
                        <span className="rounded-full border border-border px-2 py-0.5 text-xs font-semibold tabular-nums text-muted-foreground">
                          {stamp.recordedCalls.toLocaleString("en-US")}
                        </span>
                      </div>
                      <dl className="mt-4 grid gap-2 text-xs">
                        <div className="flex justify-between gap-4">
                          <dt className="text-muted-foreground">First use</dt>
                          <dd className="m-0 text-right text-foreground">
                            {format(stamp.firstSeenAt)}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-4">
                          <dt className="text-muted-foreground">Last use</dt>
                          <dd className="m-0 text-right text-foreground">
                            {format(stamp.lastSeenAt)}
                          </dd>
                        </div>
                        <div className="flex justify-between gap-4">
                          <dt className="text-muted-foreground">Recorded calls</dt>
                          <dd className="m-0 text-right text-foreground">
                            {stamp.recordedCalls.toLocaleString("en-US")}
                          </dd>
                        </div>
                      </dl>
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
          </>
        )}
      </section>
      </>
      ) : null}

      {showWatch ? (
      <section id="agent-activity" className="scroll-mt-40 grid gap-4 rounded-xl border border-border bg-card p-4 sm:p-6">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h2 className="m-0 text-lg font-semibold">Recent recorded verdicts</h2>
          </div>
          <span
            className={`w-fit rounded-full border px-2.5 py-1 text-xs font-semibold ${lifecycleClasses(
              passport.agent.status
            )}`}
          >
            Registry · {cleanedText(passport.agent.status, 24)}
          </span>
        </div>
        {passport.recentVerdicts.length === 0 ? (
          <p className="m-0 text-sm text-muted-foreground">
            No recorded verdicts. Rate-limit and malformed-request rejections may occur before
            an agent audit row exists.
          </p>
        ) : (
          <>
            <ol className="m-0 grid list-none gap-2 p-0">
              {passport.recentVerdicts.slice(0, VERDICT_PREVIEW_LIMIT).map((entry) => (
                <li
                  key={entry.id}
                  data-outcome-category={callOutcome(entry.status).category}
                  className="grid min-w-0 gap-2 rounded-lg border border-border bg-secondary/30 p-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center"
                >
                  <div className="min-w-0">
                    <p className="m-0 break-words text-sm font-semibold text-foreground">
                      {cleanedText(entry.provider ?? "gateway", 40)}
                      {entry.model ? ` · ${cleanedText(entry.model, 100)}` : ""}
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {format(entry.createdAt)}
                      {entry.authMethod ? ` · ${recordedAuthenticationLabel(entry.authMethod)}` : ""}
                    </p>
                  </div>
                  <div className="w-fit">
                    <StatusPill status={entry.status as StatusType} label={verdictLabel(entry.status)} />
                  </div>
                </li>
              ))}
            </ol>
            {passport.recentVerdicts.length > VERDICT_PREVIEW_LIMIT ? (
              <details className="pc-disclosure pc-disclosure--inline">
                <summary className="pc-disclosure__summary">
                  <span className="pc-disclosure__text">
                    <strong>Show all ({passport.recentVerdicts.length})</strong>
                  </span>
                  <ChevronDown className="pc-disclosure__chevron" aria-hidden="true" />
                </summary>
                <ol className="m-0 grid list-none gap-2 p-0">
                  {passport.recentVerdicts.slice(VERDICT_PREVIEW_LIMIT).map((entry) => (
                    <li
                      key={entry.id}
                      data-outcome-category={callOutcome(entry.status).category}
                      className="grid min-w-0 gap-2 rounded-lg border border-border bg-secondary/30 p-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center"
                    >
                      <div className="min-w-0">
                        <p className="m-0 break-words text-sm font-semibold text-foreground">
                          {cleanedText(entry.provider ?? "gateway", 40)}
                          {entry.model ? ` · ${cleanedText(entry.model, 100)}` : ""}
                        </p>
                        <p className="mt-1 text-xs text-muted-foreground">
                          {format(entry.createdAt)}
                          {entry.authMethod ? ` · ${recordedAuthenticationLabel(entry.authMethod)}` : ""}
                        </p>
                      </div>
                      <div className="w-fit">
                        <StatusPill status={entry.status as StatusType} label={verdictLabel(entry.status)} />
                      </div>
                    </li>
                  ))}
                </ol>
              </details>
            ) : null}
          </>
        )}
      </section>
      ) : null}
    </>
  );
}
