import React from 'react';
import './errorBoundary.css';

interface ErrorBoundaryProps {
  children: React.ReactNode;
  /** Действие для второй кнопки (например, «Открыть тюнер»); без него — только перезагрузка. */
  onReset?: () => void;
  resetLabel?: string;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * Граница ошибок: исключение в рендере любого экрана раньше оставляло пустую
 * страницу без объяснения. Теперь пользователь видит, что произошло, и может
 * перезагрузить страницу или уйти на другой экран.
 *
 * Сбрасывается сменой `key` у родителя — так новая вкладка получает чистую попытку.
 */
export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  private handleReset = () => {
    this.setState({ error: null });
    this.props.onReset?.();
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    const { onReset, resetLabel = 'Попробовать снова' } = this.props;

    return (
      <div
        role="alert"
        className="panel error-panel"
        data-testid="error-boundary"
      >
        <h2 className="error-panel-title">Что-то пошло не так</h2>
        <p className="error-panel-text">
          На этом экране произошла ошибка. Настройки и сохранённые строи не пострадали.
        </p>
        {error.message && (
          <code className="error-panel-details">
            {error.message}
          </code>
        )}
        <div className="error-panel-actions">
          {onReset && (
            <button className="btn btn-ghost" onClick={this.handleReset} data-testid="error-boundary-reset">
              {resetLabel}
            </button>
          )}
          <button
            className="btn btn-primary"
            onClick={() => window.location.reload()}
            data-testid="error-boundary-reload"
          >
            Перезагрузить страницу
          </button>
        </div>
      </div>
    );
  }
}
