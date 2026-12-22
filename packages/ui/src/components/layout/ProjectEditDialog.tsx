import { ProjectSettingsPanel } from '@/components/sections/projects/ProjectSettingsPanel';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { ScrollableOverlay } from '@/components/ui/ScrollableOverlay';
import type { ProjectEntry } from '@/lib/api/types';

export const ProjectEditDialog = ({ project, onClose }: { project: ProjectEntry | null; onClose: () => void }) => (
  <Dialog open={project !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
    <DialogContent className="w-full max-w-2xl gap-0 overflow-hidden p-0">
      <ScrollableOverlay outerClassName="max-h-[min(90vh,48rem)]" className="w-full bg-background">
        <div className="w-full p-3 sm:p-6 sm:pt-8">
          {project ? <ProjectSettingsPanel project={project} /> : null}
        </div>
      </ScrollableOverlay>
    </DialogContent>
  </Dialog>
);
