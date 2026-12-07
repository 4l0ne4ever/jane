import { Input } from '@/components/ui/input'
import { useLocalApiServer } from '@/hooks/useLocalApiServer'
import { useState, useEffect, useCallback } from 'react'
import { Eye, EyeOff, Copy, CopyCheck, RefreshCw } from 'lucide-react'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { cn } from '@/lib/utils'

/** Generates a random `sk-jane-<32 hex>` API key for LAN / local auth. */
export function generateLocalApiKey(): string {
  const bytes = new Uint8Array(16)
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256)
    }
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `sk-jane-${hex}`
}

interface ApiKeyInputProps {
  showError?: boolean
  onValidationChange?: (isValid: boolean) => void
  isServerRunning?: boolean
}

export function ApiKeyInput({
  showError = false,
  onValidationChange,
  isServerRunning,
}: ApiKeyInputProps) {
  const { apiKey, setApiKey } = useLocalApiServer()
  const [inputValue, setInputValue] = useState(apiKey.toString())
  const [showPassword, setShowPassword] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')
  const { t } = useTranslation()

  // Keep input in sync when the key is updated externally (e.g. auto-generated for LAN).
  useEffect(() => {
    setInputValue(apiKey.toString())
  }, [apiKey])

  const validateApiKey = useCallback(
    (value: string) => {
      if (!value || value.trim().length === 0) {
        setError(t('common:apiKeyRequired'))
        onValidationChange?.(false)
        return false
      }
      setError('')
      onValidationChange?.(true)
      return true
    },
    [onValidationChange, t]
  )

  useEffect(() => {
    if (showError) {
      validateApiKey(inputValue)
    }
  }, [showError, inputValue, validateApiKey])

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value
    setInputValue(value)

    // Clear error when user starts typing
    if (error && value.trim().length > 0) {
      setError('')
      onValidationChange?.(true)
    }
  }

  const handleBlur = () => {
    setApiKey(inputValue.trim())
    // Validate on blur if showError is true
    if (showError) {
      validateApiKey(inputValue)
    }
  }

  const handleGenerate = () => {
    if (isServerRunning) return
    const generated = generateLocalApiKey()
    setInputValue(generated)
    setApiKey(generated)
    setShowPassword(true)
    setError('')
    onValidationChange?.(true)
  }

  const handleCopy = () => {
    if (!inputValue) return
    void navigator.clipboard?.writeText(inputValue)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  const hasError = error && showError

  return (
    <div className="relative w-full">
      <Input
        type={showPassword ? 'text' : 'password'}
        value={inputValue}
        onChange={handleChange}
        onBlur={handleBlur}
        disabled={isServerRunning}
        className={cn(
          'w-full text-sm font-mono pr-24',
          hasError &&
            'border border-destructive focus:border-destructive focus:ring-destructive',
          isServerRunning && 'opacity-50'
        )}
        placeholder={t('common:enterApiKey')}
      />
      <div className="absolute right-2 top-1/2 transform -translate-y-1/2 flex items-center gap-1">
        <button
          onClick={handleGenerate}
          disabled={isServerRunning}
          title={t('settings:localApiServer.generateApiKey')}
          aria-label={t('settings:localApiServer.generateApiKey')}
          className="p-1 rounded hover:bg-secondary/50 text-muted-foreground disabled:opacity-40 disabled:pointer-events-none"
          type="button"
        >
          <RefreshCw size={15} />
        </button>
        <button
          onClick={() => setShowPassword(!showPassword)}
          className="p-1 rounded hover:bg-secondary/50 text-muted-foreground"
          type="button"
        >
          {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
        </button>
        <button
          onClick={handleCopy}
          disabled={!inputValue}
          className="p-1 rounded hover:bg-secondary/50 text-muted-foreground disabled:opacity-40 disabled:pointer-events-none"
          type="button"
        >
          {copied ? (
            <CopyCheck size={16} className="text-primary" />
          ) : (
            <Copy size={16} />
          )}
        </button>
      </div>
      {hasError && (
        <p className="text-destructive text-xs mt-1 absolute -bottom-5 left-0">
          {error}
        </p>
      )}
    </div>
  )
}
