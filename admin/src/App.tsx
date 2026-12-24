import { useCallback, useEffect, useMemo, useState } from "react";
import { Frame } from "./components/Frame.js";
import { Login } from "./components/Login.js";
import { type ApiClient, createApiClient, errorMessage } from "./lib/api.js";

type View =
	{ kind: "checking" } | { kind: "login" } | { kind: "frame" } | { kind: "error"; message: string };

/**
 * The panel: on load, GET /admin/api/session decides between the sign-in and the frame. A 401
 * outside the login goes back to the sign-in, which clears the data in memory with it, because
 * the frame is unmounted with all its state.
 */
export function App() {
	const [view, setView] = useState<View>({ kind: "checking" });

	const api = useMemo<ApiClient>(
		() => createApiClient({ onUnauthorized: () => setView({ kind: "login" }) }),
		[],
	);

	const checkSession = useCallback(async () => {
		setView({ kind: "checking" });
		try {
			setView((await api.isSignedIn()) ? { kind: "frame" } : { kind: "login" });
		} catch (error) {
			setView({ kind: "error", message: errorMessage(error) });
		}
	}, [api]);

	useEffect(() => {
		void checkSession();
	}, [checkSession]);

	if (view.kind === "checking") {
		return (
			<div className="login-page">
				<main className="login-card">
					<p className="status">Checking the session…</p>
				</main>
			</div>
		);
	}
	if (view.kind === "error") {
		return (
			<div className="login-page">
				<main className="login-card">
					<div className="brand">
						<h1 className="brand-title">
							Full RAG <span>admin</span>
						</h1>
					</div>
					<div className="field">
						<p className="error">{view.message}</p>
						<button
							type="button"
							className="button button-primary"
							onClick={() => void checkSession()}
						>
							Try again
						</button>
					</div>
				</main>
			</div>
		);
	}
	if (view.kind === "login") {
		return <Login api={api} onSignedIn={() => setView({ kind: "frame" })} />;
	}
	return <Frame api={api} onSignedOut={() => setView({ kind: "login" })} />;
}
