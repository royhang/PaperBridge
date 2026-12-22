import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  fallbackTitle?: string;
  onReset?: () => void;
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[ErrorBoundary]', error, info.componentStack);
  }

  private handleReset = () => {
    this.setState({ error: null });
    this.props.onReset?.();
  };

  render() {
    if (!this.state.error) return this.props.children;
    const title = this.props.fallbackTitle ?? '模块渲染异常';
    return (
      <div className="eb-card" role="alert">
        <div className="eb-title">{title}</div>
        <div className="eb-msg">{this.state.error.message || '未知错误'}</div>
        <button type="button" className="btn sm" onClick={this.handleReset}>
          点击重试
        </button>
      </div>
    );
  }
}
