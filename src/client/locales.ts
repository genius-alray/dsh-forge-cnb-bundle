/**
 * The CNB client namespace: dictionaries and the typed key set.
 *
 * The text itself lives in `locale/en.json` and `locale/zh.json` (one source per language, shared with the package's
 * display metadata), and is inlined into the client bundle at build time. Declaring the namespace here is what gives
 * every slot registration a typed `t` seat; both baseline locales are required by the locale service's typed
 * `register` overload, so a missing translation is a compile error rather than a Chinese string in an English UI.
 */

import type {} from '@deepseek-ai/dsh-client-ui-slots/client'

import en from '../../locale/en.json'
import zh from '../../locale/zh.json'

/** The UI dictionary keys of the `cnb` namespace, derived from the English dictionary. */
export type CnbKey = keyof typeof en.ui

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    cnb: CnbKey
  }
}

/** Both baseline dictionaries, as the locale service's typed registration requires. */
export const dictionaries: Record<'en' | 'zh', Record<CnbKey, string>> = { en: en.ui, zh: zh.ui }
