import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { projectActionIcon } from '@/lib/projectActions';
import type { TerminalTab } from '@/stores/useTerminalStore';

const TabIcon = ({ tab }: { tab: TerminalTab | undefined }) => (
  <Icon name={tab?.iconKey ? projectActionIcon(tab.iconKey) : 'terminal'} className="size-4 shrink-0" />
);

type TerminalTabDropdownProps = {
  tabs: TerminalTab[];
  activeTab: TerminalTab | undefined;
  onSelect: (tabId: string) => void;
  onClose: (tab: TerminalTab) => void;
  onCreate: () => void;
};

/** A folder's terminals in one menu: tabs side by side do not fit a panel or a phone. */
export const TerminalTabDropdown = ({ tabs, activeTab, onSelect, onClose, onCreate }: TerminalTabDropdownProps) => {
  const label = activeTab ? `Switch terminal, current: ${activeTab.label}` : 'Switch terminal';
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          title={label}
          aria-label={label}
          className="h-8 min-w-0 max-w-full justify-start gap-1.5 px-2 py-1 normal-case"
        >
          <TabIcon tab={activeTab} />
          <span className="min-w-0 truncate text-left font-medium">{activeTab?.label ?? 'Terminal'}</span>
          <Icon name="arrow-down-s" className="size-4 shrink-0 opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        {tabs.map((tab) => (
          <DropdownMenuItem key={tab.id} title={tab.label} onClick={() => onSelect(tab.id)} className="group/tab min-w-0">
            <TabIcon tab={tab} />
            <span className="min-w-0 flex-1 truncate">{tab.label}</span>
            {tab === activeTab ? <Icon name="check" className="size-3.5 shrink-0 text-primary" /> : null}
            <button
              type="button"
              title="Close tab"
              aria-label="Close tab"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onClose(tab);
              }}
              className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity hover:bg-interactive-hover hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none group-hover/tab:opacity-100 pointer-coarse:size-7 pointer-coarse:opacity-100"
            >
              <Icon name="close" className="size-3" />
            </button>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={onCreate}>
          <Icon name="add" className="size-3.5" />
          New tab
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
};
