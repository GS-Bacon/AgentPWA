import type { ComponentPropsWithoutRef } from 'react';
import { t } from '../lib/lang.ts';
import { IconPlus, IconSearch } from './Icons.tsx';

type SearchProps = Pick<ComponentPropsWithoutRef<'input'>, 'id' | 'maxLength' | 'required' | 'placeholder'> & {
  label: string;
  value: string;
  onChange: (value: string) => void;
};

/** 虫眼鏡の部分を押しても検索欄にフォーカスする。 */
export function SearchField({ label, value, onChange, placeholder = t('検索', 'Search'), ...props }: SearchProps) {
  return (
    <label className="search-field">
      <IconSearch size={14} />
      <input type="search" aria-label={label} placeholder={placeholder} value={value}
        onChange={e => onChange(e.target.value)} {...props} />
    </label>
  );
}

export function NewSessionButton({ onClick }: { onClick: () => void }) {
  const label = t('新しいセッション', 'New session');
  return (
    <button type="button" className="btn btn-ghost btn-icon-sm" aria-label={label} data-hover={label} onClick={onClick}>
      <IconPlus size={18} />
    </button>
  );
}
