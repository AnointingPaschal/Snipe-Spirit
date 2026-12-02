// Error boundary — a render error in one tab must never blank the whole
// app again (the Activity tab once did exactly that: white screen until a
// reload). The boundary catches the error and shows an honest inline card
// with a retry, while the header and navigation stay usable.
import { Component, type ReactNode } from 'react';

interface Props {
  tab: string;
  children: ReactNode;
}

interface State {
  error: Error | null;
}

export default class TabErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error) {
    // Logged to the console for debugging — never shown as a blank page.
    console.error(`[Snipe Spirit] ${this.props.tab} tab crashed:`, error);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="mt-6 bg-panel p-6 text-center ring-1 ring-line">
          <p className="text-lg font-black">This tab hit a problem</p>
          <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-muted">
            {this.props.tab} could not be shown ({this.state.error.message || 'unexpected error'}).
            Your positions and balance are safe — this is a display error, not a trade error.
          </p>
          <div className="mt-4 flex justify-center gap-2">
            <button
              onClick={() => this.setState({ error: null })}
              className="bg-green px-5 py-3 text-sm font-black text-white transition active:scale-[0.98]"
            >
              Try again
            </button>
            <button
              onClick={() => window.location.reload()}
              className="bg-panel px-5 py-3 text-sm font-black ring-1 ring-line transition active:scale-[0.98]"
            >
              Reload page
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
