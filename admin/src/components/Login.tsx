import { type FormEvent, useEffect, useRef, useState } from "react";
import { type ApiClient, errorMessage, isApiError } from "../lib/api.js";
import { Logo } from "./Logo.js";

interface LoginProps {
	api: ApiClient;
	onSignedIn(): void;
}

/**
 * The sign-in page: the key in a password field inside a form. The field is cleared after the
 * attempt, whatever the answer; the error shows under the field; a 429 keeps the button off until
 * the seconds it names have passed.
 */
export function Login({ api, onSignedIn }: LoginProps) {
	const [key, setKey] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [waitSeconds, setWaitSeconds] = useState(0);
	const inputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		document.title = "Sign in";
	}, []);

	// The countdown of the 429: every second reschedules the next one, until the button is back.
	useEffect(() => {
		if (waitSeconds <= 0) return;
		const timer = setTimeout(() => setWaitSeconds((seconds) => seconds - 1), 1000);
		return () => clearTimeout(timer);
	}, [waitSeconds]);

	const submit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (waitSeconds > 0) return;
		setError(null);
		const attempted = key;
		// The key is cleared after the attempt, whatever the answer: it never stays in the field.
		setKey("");
		try {
			await api.signIn(attempted);
			onSignedIn();
		} catch (caught) {
			setError(errorMessage(caught));
			inputRef.current?.focus();
			if (isApiError(caught) && caught.status === 429) {
				setWaitSeconds(caught.retryAfter ?? 1);
			}
		}
	};

	return (
		<div className="login-page">
			<main className="login-card">
				<div className="brand">
					<Logo />
					<h1 className="brand-title">
						Full RAG <span>admin</span>
					</h1>
				</div>
				<form className="login-form" onSubmit={submit}>
					<div className="field">
						<label htmlFor="admin-key">Admin key</label>
						<input
							ref={inputRef}
							id="admin-key"
							name="admin-key"
							type="password"
							autoComplete="off"
							value={key}
							onChange={(event) => setKey(event.target.value)}
						/>
						<div className="hint">
							The ADMIN_KEY of the server. Application keys do not work here.
						</div>
						{error !== null && (
							<div className="error" role="alert">
								{error}
							</div>
						)}
					</div>
					<button type="submit" className="button button-primary" disabled={waitSeconds > 0}>
						Sign in
					</button>
				</form>
			</main>
		</div>
	);
}
