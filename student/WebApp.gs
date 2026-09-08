/**
 * The student project's only entry point.
 *
 * This project exists so that the consent screen a student sees says
 * "see your Google Sheets" and "see your email address", and nothing else.
 *
 * The main project cannot do that. It is deployed executeAs USER_ACCESSING, so
 * every person who opens any page in it authorises every scope the project
 * declares -- gmail.readonly to read the card-office feed, script.send_mail to
 * alert staff, script.external_request to reach Transit, script.scriptapp to
 * manage its own triggers. All four are correct for a pipeline run by a handful
 * of staff. None of them can be asked of ten thousand students to check whether
 * a bus pass works.
 *
 * USER_DEPLOYING would have been the cheap fix, and it does not work here: the
 * project is owned from lusu.ca while students sign in from lakeheadu.ca, and
 * Session.getActiveUser().getEmail() returns empty across domains. That call IS
 * the identity model -- there is no typed-ID fallback by design -- so the page
 * would identify nobody.
 *
 * There is no ?page= routing. A project with one page cannot be navigated to
 * another one, which is a smaller surface than a router that must be trusted.
 */
function doGet() {
  return HtmlService.createTemplateFromFile('StudentPage')
    .evaluate()
    .setTitle('LUSU U-Pass')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/** Inline a shared HTML fragment. Apps Script has no asset pipeline. */
function include(name) {
  return HtmlService.createHtmlOutputFromFile(name).getContent();
}
