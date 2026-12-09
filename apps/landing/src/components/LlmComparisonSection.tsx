import type { LandingCopy } from "../data/translations.ts"
import { CheckIcon, CropReticleIcon, KeyApiIcon } from "./Icons.tsx"
import { Reveal } from "./Reveal.tsx"

export interface LlmComparisonSectionProps {
  comparison: LandingCopy["llmComparison"]
}

export function LlmComparisonSection({ comparison }: LlmComparisonSectionProps) {
  return (
    <section
      id="llm-modes"
      aria-labelledby="llm-modes-heading"
      className="scroll-mt-16 py-12 sm:py-16"
    >
      <div className="mx-auto max-w-[1200px] px-4 sm:px-6 lg:px-8">
        <Reveal>
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12 lg:items-end lg:gap-12">
            <div className="lg:col-span-6">
              <p className="font-mono-spec text-xs font-medium uppercase tracking-widest text-[var(--accent)]">
                {comparison.kicker}
              </p>
              <h2
                id="llm-modes-heading"
                className="font-display mt-3 text-3xl font-semibold leading-[1.12] text-[var(--ink)] sm:text-4xl"
              >
                {comparison.heading}
              </h2>
            </div>

            <p className="text-base leading-relaxed text-[var(--ink-muted)] lg:col-span-6">
              {comparison.subheading}
            </p>
          </div>
        </Reveal>

        <div className="mt-8 grid grid-cols-1 gap-5 md:grid-cols-2 lg:gap-6">
          {/* No LLM panel: full local baseline with zero AI API key */}
          <Reveal delayMs={40} className="h-full min-w-0">
            <article className="flex h-full min-w-0 flex-col rounded-[14px] border border-[var(--border)] bg-[var(--surface)] p-5 shadow-[var(--card-shadow)] sm:p-6">
              <div className="flex items-center justify-between gap-3">
                <span className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] bg-[var(--surface-2)] text-[var(--ink)]">
                  <CropReticleIcon size={19} />
                </span>
                <span className="font-mono-spec rounded-[6px] bg-[var(--surface-2)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--ink-subtle)]">
                  {comparison.withoutLlm.badge}
                </span>
              </div>

              <h3 className="font-display mt-4 text-xl font-semibold text-[var(--ink)]">
                {comparison.withoutLlm.title}
              </h3>
              <p className="mt-1.5 text-sm leading-relaxed text-[var(--ink-muted)]">
                {comparison.withoutLlm.summary}
              </p>

              <ul
                role="list"
                className="mt-5 divide-y divide-[var(--border)] border-t border-[var(--border)]"
              >
                {comparison.withoutLlm.items.map((item) => (
                  <li key={item} className="flex items-start gap-2.5 py-3 text-sm leading-relaxed text-[var(--ink-subtle)]">
                    <CheckIcon size={15} className="mt-1 shrink-0 text-[var(--accent)]" />
                    <span className="min-w-0">{item}</span>
                  </li>
                ))}
              </ul>
            </article>
          </Reveal>

          {/* With LLM panel: optional BYOK automation layer */}
          <Reveal delayMs={90} className="h-full min-w-0">
            <article className="flex h-full min-w-0 flex-col rounded-[14px] border border-[var(--border-strong)] bg-[var(--surface)] p-5 shadow-[var(--card-shadow)] sm:p-6">
              <div className="flex items-center justify-between gap-3">
                <span className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] bg-[var(--accent-soft)] text-[var(--accent)]">
                  <KeyApiIcon size={19} />
                </span>
                <span className="font-mono-spec rounded-[6px] bg-[var(--accent-soft)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--ink-subtle)]">
                  {comparison.withLlm.badge}
                </span>
              </div>

              <h3 className="font-display mt-4 text-xl font-semibold text-[var(--ink)]">
                {comparison.withLlm.title}
              </h3>
              <p className="mt-1.5 text-sm leading-relaxed text-[var(--ink-muted)]">
                {comparison.withLlm.summary}
              </p>

              <ul
                role="list"
                className="mt-5 divide-y divide-[var(--border)] border-t border-[var(--border)]"
              >
                {comparison.withLlm.items.map((item) => (
                  <li key={item} className="flex items-start gap-2.5 py-3 text-sm leading-relaxed text-[var(--ink-subtle)]">
                    <CheckIcon size={15} className="mt-1 shrink-0 text-[var(--accent)]" />
                    <span className="min-w-0">{item}</span>
                  </li>
                ))}
              </ul>
            </article>
          </Reveal>
        </div>

        <p className="mt-5 max-w-3xl text-xs leading-relaxed text-[var(--ink-muted)]">
          {comparison.footnote}
        </p>
      </div>
    </section>
  )
}
