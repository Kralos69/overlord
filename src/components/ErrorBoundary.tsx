import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, RefreshCw, RotateCcw } from "lucide-react";

interface ErrorBoundaryProps {
  children: ReactNode;
  /** Human-readable name of the wrapped surface (shown in the recovery card). */
  label?: string;
  /** Optional callback fired when the user recovers the module in place. */
  onReset?: () => void;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * Obsidian recovery shell. Isolates a render/WebGL failure to the wrapped
 * surface so an edge case in Topology or the 3D Observatory never blanks the
 * whole HUD.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(
      `[overlord] ${this.props.label ?? "workspace"} render fault`,
      error,
      info.componentStack,
    );
  }

  private recover = () => {
    this.setState({ error: null });
    this.props.onReset?.();
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    const label = this.props.label ?? "This module";
    return (
      <div className="error-boundary" role="alert">
        <div className="error-boundary-card">
          <div className="error-boundary-icon">
            <AlertTriangle size={20} />
          </div>
          <div className="eyebrow">OBSIDIAN RECOVERY SHELL</div>
          <h2>Render fault isolated</h2>
          <p>
            <b>{label}</b> hit an unexpected render or WebGL edge case. The local engine link and
            every other panel stay intact — recover the module in place or reload the HUD.
          </p>
          <code>{error.message || "Unknown render error"}</code>
          <div className="error-boundary-actions">
            <button type="button" className="secondary-button" onClick={() => window.location.reload()}>
              <RefreshCw size={13} /> RELOAD UI
            </button>
            <button type="button" className="confirm-quit" onClick={this.recover}>
              <RotateCcw size={13} /> RECOVER MODULE
            </button>
          </div>
        </div>
      </div>
    );
  }
}
