// How a tool call looks to clients, live and in the transcript: its output,
// the metadata renderers use, and the skill a read of a SKILL.md loads.
import { redactAttachmentPaths, redactAttachmentValues, textFromContent } from './attachments.js';
import { createSkillReadClassifier } from './skill-read-classifier.js';

/** A Pi tool result as tool part fields. The path of a temporary output file is never sent. */
export const projectToolResult = (result, isError) => {
  const output = redactAttachmentPaths(textFromContent(result?.content));
  // An extension may give any value; the characters of a string are no fields.
  const details = typeof result?.details === 'object' ? result.details : {};
  const { fullOutputPath, ...metadata } = redactAttachmentValues(details) ?? {};
  return {
    ...(output ? { output } : {}),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    ...(isError && output ? { error: output } : {}),
  };
};

export const createToolPresentation = ({ platform }) => {
  /** One classifier per runtime: Pi's skills are read once and again after a reload. */
  const classifiers = new WeakMap();
  const classifierFor = (runtime) => {
    let classifier = classifiers.get(runtime);
    if (!classifier) {
      const { skills } = runtime.services?.resourceLoader?.getSkills() ?? {};
      classifiers.set(runtime, classifier = createSkillReadClassifier({ cwd: runtime.cwd, skills, platform }));
    }
    return classifier;
  };
  return {
    forgetSkills: (runtime) => classifiers.delete(runtime),
    /** A call's metadata, with the skill it loads when it does. */
    metadataOf(runtime, metadata, toolName, args) {
      const skill = classifierFor(runtime)(toolName, args);
      return skill ? { ...metadata, pichamber: { ...metadata?.pichamber, skill } } : metadata;
    },
  };
};
