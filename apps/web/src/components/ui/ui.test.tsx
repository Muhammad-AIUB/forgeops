import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConfirmDialog } from './Dialog';
import { Pagination } from './Pagination';
import { Tabs } from './Tabs';
import { EXECUTION_STATUSES } from '@forgeops/contracts';
import { EXECUTION_STATUS_META, ExecutionStatusPill } from '../domain/status';

function ConfirmHarness({ onConfirm }: { onConfirm: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Delete thing
      </button>
      <ConfirmDialog
        open={open}
        title="Delete thing?"
        message="This cannot be undone."
        confirmLabel="Delete"
        onConfirm={() => {
          onConfirm();
          setOpen(false);
        }}
        onCancel={() => setOpen(false)}
      />
    </>
  );
}

describe('ConfirmDialog', () => {
  it('is a labelled modal that focuses Cancel, traps focus, closes on Esc and restores focus', async () => {
    const onConfirm = vi.fn();
    render(<ConfirmHarness onConfirm={onConfirm} />);
    const user = userEvent.setup();
    const trigger = screen.getByRole('button', { name: 'Delete thing' });
    await user.click(trigger);

    const dialog = screen.getByRole('alertdialog', { name: 'Delete thing?' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();

    // Focus stays inside the dialog.
    await user.tab();
    expect(screen.getByRole('button', { name: 'Delete' })).toHaveFocus();
    await user.tab();
    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.tab({ shift: true });
    expect(dialog.contains(document.activeElement)).toBe(true);

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(trigger).toHaveFocus();
  });

  it('runs the action only on confirm', async () => {
    const onConfirm = vi.fn();
    render(<ConfirmHarness onConfirm={onConfirm} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Delete thing' }));
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});

describe('Pagination', () => {
  it('shows the range and disables Prev on the first page', async () => {
    const onPageChange = vi.fn();
    render(<Pagination page={1} pageSize={20} total={45} onPageChange={onPageChange} />);
    expect(screen.getByText('1–20 of 45')).toBeInTheDocument();
    expect(screen.getByText('Page 1 of 3')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Previous page' })).toBeDisabled();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Next page' }));
    expect(onPageChange).toHaveBeenCalledWith(2);
  });

  it('disables Next on the last page', async () => {
    const onPageChange = vi.fn();
    render(<Pagination page={3} pageSize={20} total={45} onPageChange={onPageChange} />);
    expect(screen.getByText('41–45 of 45')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Previous page' }));
    expect(onPageChange).toHaveBeenCalledWith(2);
  });

  it('handles an empty result', () => {
    render(<Pagination page={1} pageSize={20} total={0} onPageChange={() => undefined} />);
    expect(screen.getByText('No results')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
  });
});

describe('Tabs', () => {
  it('supports arrow-key navigation', async () => {
    function Harness() {
      const [v, setV] = useState('a');
      return <Tabs label="Sections" value={v} onChange={setV} tabs={[{ id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }]} />;
    }
    render(<Harness />);
    const user = userEvent.setup();
    screen.getByRole('tab', { name: 'Alpha' }).focus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('tab', { name: 'Beta' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Beta' })).toHaveFocus();
  });
});

describe('execution status vocabulary', () => {
  it('maps every contract status to a distinct label and icon', () => {
    const labels = new Set(EXECUTION_STATUSES.map((s) => EXECUTION_STATUS_META[s].label));
    const icons = new Set(EXECUTION_STATUSES.map((s) => EXECUTION_STATUS_META[s].Icon));
    expect(labels.size).toBe(EXECUTION_STATUSES.length);
    expect(icons.size).toBe(EXECUTION_STATUSES.length);
    render(<ExecutionStatusPill status="WAITING_FOR_APPROVAL" />);
    expect(screen.getByText('Waiting for approval')).toBeInTheDocument();
  });
});
