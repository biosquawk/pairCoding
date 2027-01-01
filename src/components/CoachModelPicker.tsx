import { useId, useRef } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { getUiLocale, t } from '../i18n';
import type { CoachModelOption } from '../shared/coachModel';
import type { Locale } from '../shared/durable-project';

type Props = {
  models: readonly CoachModelOption[];
  selected?: string;
  disabled?: boolean;
  locale?: Locale;
  onSelect(id: string): void;
};

export function CoachModelPicker({ models, selected, disabled, locale, onSelect }: Props) {
  const panelId = useId();
  const currentLabel = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const current = models.find(model => model.id === selected);
  const label = t('Model trenera', {}, locale);

  return <>
    <button ref={trigger} type="button" aria-label={label} aria-describedby={currentLabel}
      popoverTarget={panelId} disabled={disabled}
      className="flex items-center gap-1.5 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-[11px] hover:border-zinc-400 disabled:opacity-60">
      <span id={currentLabel}>{current?.label ?? selected ?? label}</span>
      <ChevronDown aria-hidden="true" className="h-3 w-3" />
    </button>
    <div id={panelId} ref={panel} popover="auto" role="group" aria-label={label}
      className="fixed inset-auto m-0 overflow-y-auto rounded-md border border-zinc-700 bg-zinc-900 p-1 text-zinc-100 shadow-xl"
      onBeforeToggle={event => {
        if (event.newState !== 'open' || !trigger.current) return;
        const bounds = trigger.current.getBoundingClientRect();
        const width = Math.min(328, window.innerWidth - 16);
        const top = bounds.bottom + 5;
        Object.assign(event.currentTarget.style, {
          width:width+'px', left:Math.max(8, Math.min(bounds.left, window.innerWidth - width - 8))+'px',
          top:top+'px', maxHeight:Math.max(60, window.innerHeight - top - 8)+'px',
        });
      }}
      onToggle={event => {
        if (event.newState === 'open')
          (event.currentTarget.querySelector<HTMLButtonElement>('button[aria-pressed="true"]') ??
            event.currentTarget.querySelector<HTMLButtonElement>('button'))?.focus();
      }}
      onKeyDown={event => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const options = Array.from(event.currentTarget.querySelectorAll('button'));
        const index = options.findIndex(option => option === document.activeElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 :
          (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
        options[next]?.focus();
      }}>
      {models.map(model => <button key={model.id} type="button" aria-pressed={model.id === selected}
        disabled={disabled} onClick={() => {
          panel.current?.hidePopover();
          trigger.current?.focus();
          if (model.id !== selected) onSelect(model.id);
        }}
        className="flex w-full items-center gap-2 rounded px-2.5 py-2 text-left hover:bg-zinc-800 focus-visible:bg-zinc-800 aria-pressed:bg-zinc-800 disabled:opacity-60">
        <span className="min-w-0 flex-1">
          <span className="block text-xs font-medium">{model.label}</span>
          {model.highlight && <span className="mt-0.5 block text-[11px] text-zinc-300">
            {model.highlight[locale ?? getUiLocale()]}
          </span>}
        </span>
        {model.id === selected && <Check aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-emerald-400" />}
      </button>)}
    </div>
  </>;
}
