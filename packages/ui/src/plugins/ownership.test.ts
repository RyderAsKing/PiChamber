import { describe, expect, test } from 'bun:test';

import { getTurnArtifact } from './registry';

const on = (...ids: string[]) => (id: string) => ids.includes(id);
const finished = { working: false, isPluginOn: on() };

describe('getTurnArtifact draws only what a native plugin made', () => {
  test('a stamped result draws whether the plugin is on or off', () => {
    const page = { pichamberPlugin: 'visuals', title: 'Sales', html: '<p>x</p>' };
    expect(getTurnArtifact('render_html', page, finished)).not.toBeNull();
    expect(getTurnArtifact('render_html', page, { working: false, isPluginOn: on('visuals') })).not.toBeNull();
  });

  test('an older unstamped result in the plugin\'s exact shape still draws', () => {
    expect(getTurnArtifact('render_html', { title: 'Sales', html: '<p>x</p>', height: 300 }, finished)).not.toBeNull();
    expect(getTurnArtifact('render_choices', { title: 'Which?', options: [{ id: 'a', label: 'A', html: '<p>a</p>' }], answer: null }, finished)).not.toBeNull();
    expect(getTurnArtifact('subagent', { mode: 'single', agentScope: 'user', results: [{ agent: 'a', task: 't', status: 'done' }] }, finished)).not.toBeNull();
  });

  test('another extension\'s tool of the same name does not, even with the plugin on', () => {
    const plugins = { working: false, isPluginOn: on('visuals', 'subagents') };
    expect(getTurnArtifact('render_html', { html: '<p>x</p>', source: 'mine' }, plugins)).toBeNull();
    expect(getTurnArtifact('render_html', { pichamberPlugin: 'subagents', html: '<p>x</p>' }, plugins)).toBeNull();
    expect(getTurnArtifact('subagent', { mode: 'single', runId: 'r1', results: [{ agent: 'worker', exitCode: -2, detached: true }] }, plugins)).toBeNull();
  });

  test('a running call with no details yet draws only while its plugin is on', () => {
    expect(getTurnArtifact('render_html', undefined, { working: true, isPluginOn: on('visuals') })).not.toBeNull();
    expect(getTurnArtifact('render_html', undefined, { working: true, isPluginOn: on('subagents') })).toBeNull();
    expect(getTurnArtifact('subagent', {}, { working: true, isPluginOn: on() })).toBeNull();
  });

  test('tools no native plugin draws get nothing', () => {
    expect(getTurnArtifact('bash', { pichamberPlugin: 'visuals' }, finished)).toBeNull();
    expect(getTurnArtifact(undefined, undefined, finished)).toBeNull();
  });
});
