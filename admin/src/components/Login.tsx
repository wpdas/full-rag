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
 * the seconds it names have passed; an empty key sends nothing; and while a request is in flight
 * the button is off and a second Enter does nothing.
 */
export function Login({ api, onSignedIn }: LoginProps) {
	const [key, setKey] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [waitSeconds, setWaitSeconds] = useState(0);
	const [pending, setPending] = useState(false);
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
		// One request at a time: while it is in flight the button is off and a second Enter
		// does nothing, and an empty key sends nothing.
		if (waitSeconds > 0 || pending || key === "") return;
		setError(null);
		const attempted = key;
		// The key is cleared after the attempt, whatever the answer: it never stays in the field.
		setKey("");
		setPending(true);
		try {
			await api.signIn(attempted);
			onSignedIn();
		} catch (caught) {
			setError(errorMessage(caught));
			inputRef.current?.focus();
			if (isApiError(caught) && caught.status === 429) {
				setWaitSeconds(caught.retryAfter ?? 1);
			}
		} finally {
			setPending(false);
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
					<button
						type="submit"
						className="button button-primary"
						disabled={waitSeconds > 0 || pending}
					>
						Sign in
					</button>
				</form>
			</main>
		</div>
	);
}
