import { CallbackRouter, type CallbackHandler } from "./router.js";

export interface TelegramCallbackHandlers<TCallback> {
  sessionSelect: CallbackHandler<[TCallback, string]>;
  sessionDelete: CallbackHandler<[TCallback, string]>;
  sessionDeletePage: CallbackHandler<[TCallback, string]>;
  sessionPage: CallbackHandler<[TCallback, string]>;
  modelSet: CallbackHandler<[TCallback, string]>;
  modelPage: CallbackHandler<[TCallback, string]>;
  questionOption: CallbackHandler<[TCallback, string]>;
  questionCustom: CallbackHandler<[TCallback, string]>;
  questionDone: CallbackHandler<[TCallback, string]>;
  permission: CallbackHandler<[TCallback, string]>;
  providerPage: CallbackHandler<[TCallback, string]>;
  oauthCallback: CallbackHandler<[TCallback, string]>;
  oauthCodeRequest: CallbackHandler<[TCallback, string]>;
}

export function createTelegramCallbackRouter<TCallback>(
  handlers: TelegramCallbackHandlers<TCallback>
): CallbackRouter<[TCallback, string]> {
  const router = new CallbackRouter<[TCallback, string]>();
  router.registerPrefix("asession:", handlers.sessionSelect);
  router.registerPrefix("adelete_session:", handlers.sessionDelete);
  router.registerPrefix("adelete_page:", handlers.sessionDeletePage);
  router.registerPrefix("alist_sessions:", handlers.sessionPage);
  router.registerPrefix("ams:", handlers.modelSet);
  router.registerPrefix("amodel:", handlers.modelPage);
  router.registerPrefix("aq:", handlers.questionOption);
  router.registerPrefix("acustom:", handlers.questionCustom);
  router.registerPrefix("adone:", handlers.questionDone);
  router.registerPrefix("ap:", handlers.permission);
  router.registerPrefix("aprovider:", handlers.providerPage);
  router.registerPrefix("aoauth_callback:", handlers.oauthCallback);
  router.registerPrefix("aoauth_code:", handlers.oauthCodeRequest);
  return router;
}
