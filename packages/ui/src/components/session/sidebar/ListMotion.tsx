import React from 'react';
import { flushSync } from 'react-dom';
import { ListMotionContext } from './listMotionContext';
import { captureList, playList, type ListSnapshot } from './rowMotion';

interface ListMotionProps {
  /** The sessions in the order shown. A new order is what moves the list. */
  order: string;
  /** What the list is a list of: its view, folder and search. Another one is there at once. */
  scope: string;
  className?: string;
  children: React.ReactNode;
}

/**
 * Moves the sidebar's rows to their new places when their order changes. A
 * class, because only getSnapshotBeforeUpdate sees the old places in time.
 */
export class ListMotion extends React.Component<ListMotionProps> {
  private readonly root = React.createRef<HTMLDivElement>();

  private readonly change = (change: () => void) => {
    const before = captureList(this.root.current);
    flushSync(change);
    playList(this.root.current, before, Infinity);
  };

  getSnapshotBeforeUpdate({ order, scope }: ListMotionProps): ListSnapshot | null {
    return scope === this.props.scope && order !== this.props.order ? captureList(this.root.current) : null;
  }

  componentDidUpdate(_props: ListMotionProps, _state: unknown, before: ListSnapshot | null) {
    playList(this.root.current, before);
  }

  render() {
    return (
      <ListMotionContext.Provider value={this.change}>
        <div ref={this.root} className={this.props.className}>{this.props.children}</div>
      </ListMotionContext.Provider>
    );
  }
}
