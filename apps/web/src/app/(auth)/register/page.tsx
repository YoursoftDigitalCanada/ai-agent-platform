"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { Button, cn } from "@ai-agent-platform/ui";
import { AuthLink, AuthPanel, Notice, TextField } from "@/components/auth/auth-panel";
import { authApi } from "@/lib/auth-api";
import { useAuthStore } from "@/store/auth-store";

const registerSchema = z
  .object({
    firstName: z.string().trim().min(1, "First name is required."),
    lastName: z.string().trim().min(1, "Last name is required."),
    email: z.string().email("Enter a valid email."),
    organizationName: z.string().trim().min(1, "Organization name is required."),
    industry: z.string().trim().min(1, "Industry is required."),
    companySize: z.string().optional(),
    country: z.enum(["CA", "IN"]),
    password: z.string().min(8, "Password must be at least 8 characters.").max(100),
    confirmPassword: z.string().min(8, "Confirm your password."),
  })
  .refine((values) => values.password === values.confirmPassword, {
    message: "Passwords do not match.",
    path: ["confirmPassword"],
  });

type RegisterForm = z.infer<typeof registerSchema>;

export default function RegisterPage() {
  const router = useRouter();
  const setSession = useAuthStore((state) => state.setSession);
  const [error, setError] = useState<string | null>(null);
  const [step, setStep] = useState(0);
  const form = useForm<RegisterForm>({
    resolver: zodResolver(registerSchema),
    defaultValues: {
      firstName: "",
      lastName: "",
      email: "",
      organizationName: "",
      industry: "",
      companySize: "",
      country: "CA",
      password: "",
      confirmPassword: "",
    },
  });

  async function onSubmit(values: RegisterForm) {
    setError(null);

    try {
      const session = await authApi.register({
        firstName: values.firstName,
        lastName: values.lastName,
        email: values.email,
        organizationName: values.organizationName,
        industry: values.industry,
        companySize: values.companySize || undefined,
        country: values.country,
        password: values.password,
      });
      setSession(session);
      router.replace("/dashboard");
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Unable to create account.");
    }
  }

  const country = form.watch("country");
  const selectedCountry = countryOptions.find((option) => option.code === country) ?? countryOptions[0];

  async function next(fields: Array<keyof RegisterForm>) {
    const valid = await form.trigger(fields);
    if (valid) setStep((current) => Math.min(current + 1, steps.length - 1));
  }

  return (
    <AuthPanel
      title="Create your AI employee workspace"
      description="Start with your business country so telephony, payments, currency, timezone, and tax defaults are provisioned correctly."
      footer={
        <>
          Already have an account? <AuthLink href="/login">Sign in</AuthLink>
        </>
      }
    >
      <form className="space-y-6" onSubmit={form.handleSubmit(onSubmit)}>
        {error ? <Notice tone="error">{error}</Notice> : null}
        <StepIndicator active={step} />

        {step === 0 ? (
          <section className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <TextField
                label="First name"
                autoComplete="given-name"
                error={form.formState.errors.firstName?.message}
                {...form.register("firstName")}
              />
              <TextField
                label="Last name"
                autoComplete="family-name"
                error={form.formState.errors.lastName?.message}
                {...form.register("lastName")}
              />
            </div>
            <TextField
              label="Email"
              type="email"
              autoComplete="email"
              error={form.formState.errors.email?.message}
              {...form.register("email")}
            />
            <TextField
              label="Password"
              type="password"
              autoComplete="new-password"
              error={form.formState.errors.password?.message}
              {...form.register("password")}
            />
            <TextField
              label="Confirm password"
              type="password"
              autoComplete="new-password"
              error={form.formState.errors.confirmPassword?.message}
              {...form.register("confirmPassword")}
            />
            <Button
              className="w-full"
              type="button"
              onClick={() =>
                void next(["firstName", "lastName", "email", "password", "confirmPassword"])
              }
            >
              Continue to organization
            </Button>
          </section>
        ) : null}

        {step === 1 ? (
          <section className="space-y-4">
            <TextField
              label="Organization name"
              autoComplete="organization"
              error={form.formState.errors.organizationName?.message}
              {...form.register("organizationName")}
            />
            <TextField
              label="Industry"
              placeholder="Roofing, dental clinic, real estate..."
              error={form.formState.errors.industry?.message}
              {...form.register("industry")}
            />
            <label className="block text-sm font-medium text-zinc-700 dark:text-zinc-200">
              Company size optional
              <select
                className="mt-2 h-11 w-full rounded-md border border-zinc-200 bg-white px-3 text-sm outline-none transition focus:border-teal-600 focus:ring-2 focus:ring-teal-600/20 dark:border-zinc-800 dark:bg-zinc-950"
                {...form.register("companySize")}
              >
                <option value="">Select size</option>
                <option value="1">Just me</option>
                <option value="2-10">2–10</option>
                <option value="11-50">11–50</option>
                <option value="51-200">51–200</option>
                <option value="200+">200+</option>
              </select>
            </label>
            <div className="grid gap-3 sm:grid-cols-2">
              <Button type="button" variant="outline" onClick={() => setStep(0)}>
                Back
              </Button>
              <Button
                type="button"
                onClick={() => void next(["organizationName", "industry"])}
              >
                Choose country
              </Button>
            </div>
          </section>
        ) : null}

        {step === 2 ? (
          <section className="space-y-5">
            <div className="grid gap-3 sm:grid-cols-2">
              {countryOptions.map((option) => (
                <button
                  key={option.code}
                  type="button"
                  className={cn(
                    "rounded-2xl border p-4 text-left transition focus:outline-none focus:ring-2 focus:ring-teal-500",
                    country === option.code
                      ? "border-teal-500 bg-teal-50 dark:bg-teal-950/30"
                      : "border-zinc-200 bg-white hover:border-teal-300 dark:border-zinc-800 dark:bg-zinc-950",
                  )}
                  onClick={() => form.setValue("country", option.code, { shouldValidate: true })}
                  aria-pressed={country === option.code}
                >
                  <div className="text-3xl" aria-hidden="true">
                    {option.flag}
                  </div>
                  <h3 className="mt-3 font-semibold">{option.name}</h3>
                  <p className="mt-1 text-xs text-zinc-500">{option.recommendation}</p>
                  <div className="mt-4 grid gap-1 text-xs text-zinc-600 dark:text-zinc-300">
                    <span>{option.telephony}</span>
                    <span>{option.payments}</span>
                    <span>{option.currency}</span>
                  </div>
                </button>
              ))}
            </div>
            <CountryPreview option={selectedCountry} />
            <div className="grid gap-3 sm:grid-cols-2">
              <Button type="button" variant="outline" onClick={() => setStep(1)}>
                Back
              </Button>
              <Button type="button" onClick={() => setStep(3)}>
                Review setup
              </Button>
            </div>
          </section>
        ) : null}

        {step === 3 ? (
          <section className="space-y-5">
            <div className="rounded-2xl border border-zinc-200 bg-zinc-50 p-4 text-sm dark:border-zinc-800 dark:bg-zinc-900/40">
              <h3 className="font-semibold">Ready to provision</h3>
              <dl className="mt-4 grid gap-3 sm:grid-cols-2">
                <Summary label="Organization" value={form.getValues("organizationName")} />
                <Summary label="Industry" value={form.getValues("industry")} />
                <Summary label="Country" value={`${selectedCountry.flag} ${selectedCountry.name}`} />
                <Summary label="Telephony" value={selectedCountry.telephony} />
                <Summary label="Payments" value={selectedCountry.payments} />
                <Summary label="Currency" value={selectedCountry.currency} />
              </dl>
            </div>
            <CountryPreview option={selectedCountry} />
            <div className="grid gap-3 sm:grid-cols-2">
              <Button type="button" variant="outline" onClick={() => setStep(2)}>
                Back
              </Button>
              <Button type="submit" disabled={form.formState.isSubmitting}>
                {form.formState.isSubmitting ? "Provisioning..." : "Create workspace"}
              </Button>
            </div>
          </section>
        ) : null}
      </form>
    </AuthPanel>
  );
}

const steps = ["Account", "Organization", "Country", "Finish"] as const;

const countryOptions = [
  {
    code: "CA" as const,
    flag: "🇨🇦",
    name: "Canada",
    telephony: "Twilio",
    payments: "Stripe",
    currency: "CAD",
    timezone: "America/Toronto",
    language: "English",
    phoneRegion: "CA",
    tax: "GST/HST",
    dateFormat: "YYYY-MM-DD",
    clock: "24 hour clock",
    recommendation: "Recommended for Canadian businesses",
  },
  {
    code: "IN" as const,
    flag: "🇮🇳",
    name: "India",
    telephony: "Exotel",
    payments: "Razorpay",
    currency: "INR",
    timezone: "Asia/Kolkata",
    language: "English",
    phoneRegion: "IN",
    tax: "GST",
    dateFormat: "DD-MM-YYYY",
    clock: "12 hour clock",
    recommendation: "Recommended for Indian businesses",
  },
];

function StepIndicator({ active }: { active: number }) {
  return (
    <ol className="grid grid-cols-4 gap-2 text-center text-xs">
      {steps.map((label, index) => (
        <li key={label} className="space-y-2">
          <div
            className={cn(
              "mx-auto flex h-8 w-8 items-center justify-center rounded-full border font-semibold",
              index < active
                ? "border-teal-600 bg-teal-600 text-white"
                : index === active
                  ? "border-teal-600 text-teal-700 dark:text-teal-300"
                  : "border-zinc-200 text-zinc-400 dark:border-zinc-800",
            )}
          >
            {index < active ? "✓" : index + 1}
          </div>
          <span className={index <= active ? "text-zinc-900 dark:text-zinc-100" : "text-zinc-400"}>
            {label}
          </span>
        </li>
      ))}
    </ol>
  );
}

function CountryPreview({ option }: { option: (typeof countryOptions)[number] }) {
  return (
    <div className="rounded-2xl border border-teal-200 bg-teal-50/70 p-4 text-sm dark:border-teal-900 dark:bg-teal-950/20">
      <h3 className="font-semibold">{option.flag} Auto-configuration preview</h3>
      <dl className="mt-4 grid gap-3 sm:grid-cols-2">
        <Summary label="Telephony" value={option.telephony} />
        <Summary label="Payments" value={option.payments} />
        <Summary label="Currency" value={option.currency} />
        <Summary label="Timezone" value={option.timezone} />
        <Summary label="Language" value={option.language} />
        <Summary label="Phone region" value={option.phoneRegion} />
        <Summary label="Tax" value={option.tax} />
        <Summary label="Date/Time" value={`${option.dateFormat}, ${option.clock}`} />
      </dl>
    </div>
  );
}

function Summary({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs uppercase text-zinc-500">{label}</dt>
      <dd className="mt-1 font-medium text-zinc-900 dark:text-zinc-100">{value}</dd>
    </div>
  );
}
