/**
 * Family Safety — Cloudinary delete-helper (Google Apps Script, free).
 *
 * The dashboard can UPLOAD to Cloudinary without a secret, but DELETING needs the API secret,
 * which must never live in the app or the webpage. This tiny web app holds the secret safely and
 * deletes images when the dashboard asks (on permanent purge / 7-day cleanup).
 *
 * SETUP (one time):
 *  1. Go to https://script.google.com  ->  New project.
 *  2. Delete the sample code and paste THIS whole file in.
 *  3. Click the gear (Project Settings) -> Script properties -> Add script property, three times:
 *        CLD_CLOUD    =  isytujm2
 *        CLD_API_KEY  =  <your Cloudinary API Key>      (Cloudinary -> Settings -> API Keys)
 *        CLD_SECRET   =  <your Cloudinary API Secret>   (same page; keep it private)
 *  4. Deploy -> New deployment -> type "Web app" -> Execute as: Me -> Who has access: Anyone -> Deploy.
 *     Authorize when asked.
 *  5. Copy the Web app URL (it ends with /exec) and send it to me — I'll wire it into the dashboard.
 */

function doPost(e) {
  try {
    var props  = PropertiesService.getScriptProperties();
    var cloud  = props.getProperty('CLD_CLOUD');
    var apiKey = props.getProperty('CLD_API_KEY');
    var secret = props.getProperty('CLD_SECRET');
    var body   = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var ids    = body.public_ids || [];
    var results = [];
    for (var i = 0; i < ids.length; i++) {
      if (ids[i]) results.push(destroyAsset(ids[i], cloud, apiKey, secret));
    }
    return ContentService.createTextOutput(JSON.stringify({ ok: true, results: results }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: String(err) }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

function destroyAsset(publicId, cloud, apiKey, secret) {
  var ts = Math.floor(Date.now() / 1000);
  // Cloudinary signature: SHA1 of the signed params (sorted) with the secret appended.
  var toSign = 'public_id=' + publicId + '&timestamp=' + ts + secret;
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_1, toSign, Utilities.Charset.UTF_8);
  var sig = bytes.map(function (b) {
    var v = (b < 0 ? b + 256 : b).toString(16);
    return v.length === 1 ? '0' + v : v;
  }).join('');
  var resp = UrlFetchApp.fetch('https://api.cloudinary.com/v1_1/' + cloud + '/image/destroy', {
    method: 'post',
    payload: { public_id: publicId, api_key: apiKey, timestamp: String(ts), signature: sig },
    muteHttpExceptions: true
  });
  return publicId + ':' + resp.getResponseCode();
}

function doGet() {
  return ContentService.createTextOutput('Family Safety delete-helper is running.');
}
