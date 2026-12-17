// Independently reviewed routes and additive fields for the employee and staff journeys.
// Keep this fixture independent of the SDK and OpenAPI generators.
export const journeyOperations = {
  "acknowledgeCampusAlert": {
    "owner": "access-and-safety",
    "method": "POST",
    "path": "/api/v1/campus-alerts/{id}/acknowledgements",
    "permission": "access-and-safety.acknowledgeCampusAlert",
    "input": "bbb74eab24dfcaa8f9ff8f46a9199765f019eb3e173984844e918755185ce4f4",
    "output": "67d80848f59a7c220f03c5272a97dd528d575cded71e7b73f74cb996137a30f8"
  },
  "requestAccessReview": {
    "owner": "identity-and-tenancy",
    "method": "POST",
    "path": "/api/v1/identity/access-reviews",
    "permission": "identity-and-tenancy.requestAccessReview",
    "input": "71fc596a20f27da3dec80050e5d1f553eba34aea24c2853b853488a811e6b892",
    "output": "b1fcb23c48a0230aa8d8b5010fb33406b4ffd183463631549af249dd3d1f1c27"
  },
  "getMyAccessReview": {
    "owner": "identity-and-tenancy",
    "method": "GET",
    "path": "/api/v1/identity/access-reviews/current",
    "permission": "identity-and-tenancy.getMyAccessReview",
    "input": "71fc596a20f27da3dec80050e5d1f553eba34aea24c2853b853488a811e6b892",
    "output": "208eb1b4e528e149484ca3ad019b2024efbe1bb7127f8147a8fe1520736c2017"
  },
  "requestValetDropoff": {
    "owner": "mobility",
    "method": "POST",
    "path": "/api/v1/parking/dropoffs",
    "permission": "mobility.requestValetDropoff",
    "input": "cd49c87a9398f4c43f3b91e8fbf23bad81d4bc6f1c4f7029465f41382ab2a44e",
    "output": "810e135c48989aee8283340e5b6197da0eef054282ebd88dfc54cdcf4fb1145d"
  },
  "listValetDropoffs": {
    "owner": "mobility",
    "method": "GET",
    "path": "/api/v1/parking/dropoffs",
    "permission": "mobility.listValetDropoffs",
    "input": "e8f18039a82f82ce810d3e72bf152c42e445976a0e7049ce5aa2e4ac7f756470",
    "output": "8e019f08d083919511f2d3fa01c0d88b4a343fd969602de1ca254d8c80d1eb9d"
  },
  "getValetPin": {
    "owner": "mobility",
    "method": "GET",
    "path": "/api/v1/parking/{id}/pin",
    "permission": "mobility.getValetPin",
    "input": "51b6149857eba512d03aa601bc343dc397561122b8b6d36f11601d115fa9a0db",
    "output": "01b2e526723ed8faf7cf968e3aa549473a69165ac0ff42b8e414db5cedbac00b"
  },
  "markValetReady": {
    "owner": "mobility",
    "method": "POST",
    "path": "/api/v1/parking/{id}/ready",
    "permission": "mobility.markValetReady",
    "input": "bbb74eab24dfcaa8f9ff8f46a9199765f019eb3e173984844e918755185ce4f4",
    "output": "6c46a2a1272f334e67e6e3a252b22b03fefefa050876daed2c8d00e603100b20"
  },
  "getNotificationPreferences": {
    "owner": "notifications",
    "method": "GET",
    "path": "/api/v1/notifications/preferences",
    "permission": "notifications.getNotificationPreferences",
    "input": "71fc596a20f27da3dec80050e5d1f553eba34aea24c2853b853488a811e6b892",
    "output": "228a161b26e67b74531dc3283010a095ef314ac883b641f6d504611a5e4ae5ad"
  },
  "updateNotificationPreferences": {
    "owner": "notifications",
    "method": "POST",
    "path": "/api/v1/notifications/preferences",
    "permission": "notifications.updateNotificationPreferences",
    "input": "395d2ed635694f9b5099fbfde3ea1d73bf6312260c108cb934a67f84645d2c7f",
    "output": "228a161b26e67b74531dc3283010a095ef314ac883b641f6d504611a5e4ae5ad"
  },
  "listActivityNotifications": {
    "owner": "notifications",
    "method": "GET",
    "path": "/api/v1/notifications/activity",
    "permission": "notifications.listActivityNotifications",
    "input": "71fc596a20f27da3dec80050e5d1f553eba34aea24c2853b853488a811e6b892",
    "output": "507b022c5e44a40e7b8b64accbc04669f14f7fd779f733d3f6d48f409fe408b0"
  },
  "markNotificationsRead": {
    "owner": "notifications",
    "method": "POST",
    "path": "/api/v1/notifications/activity/read",
    "permission": "notifications.markNotificationsRead",
    "input": "b3d1adc48ed5c131dc8f395660cc4ba11bbf01c8a816211fc96479a400bcf091",
    "output": "b3d1adc48ed5c131dc8f395660cc4ba11bbf01c8a816211fc96479a400bcf091"
  },
  "getNotificationOperation": {
    "owner": "notifications",
    "method": "GET",
    "path": "/api/v1/notifications/operations/{id}",
    "permission": "notifications.getNotificationOperation",
    "input": "7342c5a40f4a12776b73b693fd2457e05a19ac42f2b3469cda403b6627bf9d88",
    "output": "64fb407e53b24499546ac85ef24e7fb45498329aa4e4e1dd97e46eaae07fdf03"
  },
  "reissueVisitMember": {
    "owner": "visitors-and-parcels",
    "method": "POST",
    "path": "/api/v1/visits/{id}/reissues",
    "permission": "visitors-and-parcels.reissueVisitMember",
    "input": "17e74ab7ccdbb72a28e71d770926a6ce920d6d75f6cd07e7ca98262cce568a4e",
    "output": "e66ef523a735da096d9d766d8ff4964a11c547671d4d97ffe3b0e1f43253f26b"
  },
  "getParcelPickupCode": {
    "owner": "visitors-and-parcels",
    "method": "GET",
    "path": "/api/v1/parcels/{id}/pickup-code",
    "permission": "visitors-and-parcels.getParcelPickupCode",
    "input": "51b6149857eba512d03aa601bc343dc397561122b8b6d36f11601d115fa9a0db",
    "output": "c65ae5924334c24cbb6438c118eae3165b8bb1cd48560dbd9a199c21dd174cbc"
  }
} as const;

export const journeyRevisions: Record<string, {fingerprint: string; fields: string[]}> = {
  "listCampusAlerts output": {
    "fingerprint": "0907ef8c2edc10ec253d921a448d6cf1ed6044ec12a0d50f473752dc276c4319",
    "fields": [
      "properties.alerts.items.properties.acknowledgedAt"
    ]
  },
  "createBookingHold input": {
    "fingerprint": "6b54645056aaf5fb03aed9d89cb1ff41ad25e2264d7a9d926dfeebbe81ec3e3d",
    "fields": [
      "properties.checkout"
    ]
  },
  "submitRating input": {
    "fingerprint": "dbe1bb18b56dda2baffaeb9c7c43154ca936644df75c5de953975f91bb27eb84",
    "fields": [
      "properties.comment"
    ]
  },
  "placeFoodOrder input": {
    "fingerprint": "ba451b6d937e85aedb6848b0ebc7dd1543990b43b5fbd7d2c58ac7fded8deee9",
    "fields": [
      "properties.checkout"
    ]
  },
  "getFoodOrder output": {
    "fingerprint": "d39ab94dc8c0a0965c807839d682d1896fda9908d2e9de0d2fd62c4c10bf4053",
    "fields": [
      "properties.timeline"
    ]
  },
  "openParkingSession output": {
    "fingerprint": "6c46a2a1272f334e67e6e3a252b22b03fefefa050876daed2c8d00e603100b20",
    "fields": [
      "properties.service.oneOf.1.properties.custody.properties.requestedAt",
      "properties.service.oneOf.1.properties.custody.properties.readyAt",
      "properties.exitedAt",
      "properties.vehicleId"
    ]
  },
  "listParkingSessions output": {
    "fingerprint": "301af223b254109cdaaa08f9dc38bc1872b8b190129a17afab8c5c9cdc17be19",
    "fields": [
      "properties.sessions.items.properties.service.oneOf.1.properties.custody.properties.requestedAt",
      "properties.sessions.items.properties.service.oneOf.1.properties.custody.properties.readyAt",
      "properties.sessions.items.properties.exitedAt",
      "properties.sessions.items.properties.vehicleId"
    ]
  },
  "getParkingSession output": {
    "fingerprint": "6c46a2a1272f334e67e6e3a252b22b03fefefa050876daed2c8d00e603100b20",
    "fields": [
      "properties.service.oneOf.1.properties.custody.properties.requestedAt",
      "properties.service.oneOf.1.properties.custody.properties.readyAt",
      "properties.exitedAt",
      "properties.vehicleId"
    ]
  },
  "requestParkingExit output": {
    "fingerprint": "6c46a2a1272f334e67e6e3a252b22b03fefefa050876daed2c8d00e603100b20",
    "fields": [
      "properties.service.oneOf.1.properties.custody.properties.requestedAt",
      "properties.service.oneOf.1.properties.custody.properties.readyAt",
      "properties.exitedAt",
      "properties.vehicleId"
    ]
  },
  "releaseParking output": {
    "fingerprint": "6c46a2a1272f334e67e6e3a252b22b03fefefa050876daed2c8d00e603100b20",
    "fields": [
      "properties.service.oneOf.1.properties.custody.properties.requestedAt",
      "properties.service.oneOf.1.properties.custody.properties.readyAt",
      "properties.exitedAt",
      "properties.vehicleId"
    ]
  },
  "requestValetReturn output": {
    "fingerprint": "6c46a2a1272f334e67e6e3a252b22b03fefefa050876daed2c8d00e603100b20",
    "fields": [
      "properties.service.oneOf.1.properties.custody.properties.requestedAt",
      "properties.service.oneOf.1.properties.custody.properties.readyAt",
      "properties.exitedAt",
      "properties.vehicleId"
    ]
  },
  "offerValetCustody output": {
    "fingerprint": "6c46a2a1272f334e67e6e3a252b22b03fefefa050876daed2c8d00e603100b20",
    "fields": [
      "properties.service.oneOf.1.properties.custody.properties.requestedAt",
      "properties.service.oneOf.1.properties.custody.properties.readyAt",
      "properties.exitedAt",
      "properties.vehicleId"
    ]
  },
  "acceptValetCustody output": {
    "fingerprint": "6c46a2a1272f334e67e6e3a252b22b03fefefa050876daed2c8d00e603100b20",
    "fields": [
      "properties.service.oneOf.1.properties.custody.properties.requestedAt",
      "properties.service.oneOf.1.properties.custody.properties.readyAt",
      "properties.exitedAt",
      "properties.vehicleId"
    ]
  },
  "returnValetVehicle output": {
    "fingerprint": "6c46a2a1272f334e67e6e3a252b22b03fefefa050876daed2c8d00e603100b20",
    "fields": [
      "properties.service.oneOf.1.properties.custody.properties.requestedAt",
      "properties.service.oneOf.1.properties.custody.properties.readyAt",
      "properties.exitedAt",
      "properties.vehicleId"
    ]
  },
  "listEvSlots output": {
    "fingerprint": "510a2f7da37a5efa5cbd47c8c71721486170f415174af1b0ea7df9f12059fb88",
    "fields": [
      "properties.slots.items.properties.ratePaisePerKwh",
      "properties.slots.items.properties.connector",
      "properties.slots.items.properties.powerKw",
      "properties.slots.items.properties.feePaise",
      "properties.slots.items.properties.benefitPaise"
    ]
  },
  "reserveEvSlot input": {
    "fingerprint": "1b090afe080917522b30b818d931573aa1d0a2ab69ab677b9b51de3d9105e249",
    "fields": [
      "properties.billing"
    ]
  },
  "reserveEvSlot output": {
    "fingerprint": "d8a9f12e7da33d4614b8e9265bd5924425682613c37a22e754c807f7474445c9",
    "fields": [
      "properties.reading.properties.runningPaise",
      "properties.billing",
      "properties.slot",
      "properties.vehicleId"
    ]
  },
  "listEvReservations output": {
    "fingerprint": "a1057cc17475c9b8df97f68a3eb47ef6523816d43fef8ec322600c66039b30e1",
    "fields": [
      "properties.reservations.items.properties.reading.properties.runningPaise",
      "properties.reservations.items.properties.billing",
      "properties.reservations.items.properties.slot",
      "properties.reservations.items.properties.vehicleId"
    ]
  },
  "confirmEvReservation output": {
    "fingerprint": "d8a9f12e7da33d4614b8e9265bd5924425682613c37a22e754c807f7474445c9",
    "fields": [
      "properties.reading.properties.runningPaise",
      "properties.billing",
      "properties.slot",
      "properties.vehicleId"
    ]
  },
  "cancelEvReservation output": {
    "fingerprint": "d8a9f12e7da33d4614b8e9265bd5924425682613c37a22e754c807f7474445c9",
    "fields": [
      "properties.reading.properties.runningPaise",
      "properties.billing",
      "properties.slot",
      "properties.vehicleId"
    ]
  },
  "getEvReservation output": {
    "fingerprint": "d8a9f12e7da33d4614b8e9265bd5924425682613c37a22e754c807f7474445c9",
    "fields": [
      "properties.reading.properties.runningPaise",
      "properties.billing",
      "properties.slot",
      "properties.vehicleId"
    ]
  },
  "reconcileEvSession input": {
    "fingerprint": "e8fa104c865ff4f723298ada42ba23744df31b2ee08c783e61d49f932acc84db",
    "fields": [
      "properties.action"
    ]
  },
  "reconcileEvSession output": {
    "fingerprint": "d8a9f12e7da33d4614b8e9265bd5924425682613c37a22e754c807f7474445c9",
    "fields": [
      "properties.reading.properties.runningPaise",
      "properties.billing",
      "properties.slot",
      "properties.vehicleId"
    ]
  },
  "createPaymentIntent output": {
    "fingerprint": "26af749a3a6a78dfc94ce5cc00f1e580d99b3c40041d06898b10c6739e8b930e",
    "fields": [
      "properties.capturedAt"
    ]
  },
  "getPaymentIntent output": {
    "fingerprint": "26af749a3a6a78dfc94ce5cc00f1e580d99b3c40041d06898b10c6739e8b930e",
    "fields": [
      "properties.capturedAt"
    ]
  },
  "recordFundingDecision output": {
    "fingerprint": "26af749a3a6a78dfc94ce5cc00f1e580d99b3c40041d06898b10c6739e8b930e",
    "fields": [
      "properties.capturedAt"
    ]
  },
  "createRefund output": {
    "fingerprint": "ee6f3c215ff022896aca326f2a8bfe10f6678479f8eb6c5f23abfe583e048851",
    "fields": [
      "properties.refundedAt",
      "properties.reason"
    ]
  },
  "getRefund output": {
    "fingerprint": "ee6f3c215ff022896aca326f2a8bfe10f6678479f8eb6c5f23abfe583e048851",
    "fields": [
      "properties.refundedAt",
      "properties.reason"
    ]
  },
  "listMyPaymentActivity output": {
    "fingerprint": "6592403d1be554f96742a2178e797616ed7fc55b9497574ff717da8cf66fa4ef",
    "fields": [
      "properties.items.items.oneOf.0.properties.payment.properties.capturedAt",
      "properties.items.items.oneOf.0.properties.rewards",
      "properties.items.items.oneOf.1.properties.refund.properties.refundedAt",
      "properties.items.items.oneOf.1.properties.refund.properties.reason",
      "properties.rewards"
    ]
  },
  "getFinanceTrace output": {
    "fingerprint": "8358650cd657fb0a10cf04f533be6841d07df17b0623ef44bc52e06dc9ad8fe8",
    "fields": [
      "properties.obligation.properties.capturedAt"
    ]
  },
  "createVisit output": {
    "fingerprint": "6146d877788b8744af8322d7d22e42479acfec151dd71e6ce9db1b5aaca24a8c",
    "fields": [
      "properties.members.items.properties.channel"
    ]
  },
  "approveVisitMember output": {
    "fingerprint": "e66ef523a735da096d9d766d8ff4964a11c547671d4d97ffe3b0e1f43253f26b",
    "fields": [
      "properties.channel"
    ]
  },
  "listExpectedVisitors output": {
    "fingerprint": "b312e4d810644344257594732714dc44e290c86cadc6b0277b0004ba02dc1b38",
    "fields": [
      "properties.visits.items.properties.members.items.properties.channel"
    ]
  },
  "listParcels output": {
    "fingerprint": "e6dfd9c80bc900310f3d6a1f909038bf1f243b82ea8371957963ca226b79dfaa",
    "fields": [
      "properties.parcels.items.properties.mine",
      "properties.parcels.items.properties.awaitingMe"
    ]
  },
  "createServiceRequest input": {
    "fingerprint": "dab3c27b9ea45bdab667b27d97ce658b1d2739fdaa84898cdcd8986952516050",
    "fields": [
      "properties.photoRef"
    ]
  },
  "getServiceRequest output": {
    "fingerprint": "9b04336f8ca791cb264525dd32cf8b0c6c19adfdd3f7f912112356edb084030e",
    "fields": [
      "properties.photoRef",
      "properties.repairPhotoRef"
    ]
  },
  "closeRepair input": {
    "fingerprint": "3630ea090c6a31e170c61298d816a0e7573f640d6917d8a80512189d3fa89f58",
    "fields": [
      "properties.repairPhotoRef"
    ]
  },
  "reportWorkplaceItem input": {
    "fingerprint": "0ac3c9599ca160bb484db5318321876070557ff57ce08df029a78ecc28286e87",
    "fields": [
      "properties.photoRef",
      "properties.matchedLostReportId"
    ]
  },
  "listWorkplaceItems output": {
    "fingerprint": "5101ab267db9be6074350deae1b4f196b1187205111c21f98ab5884f06c55fa6",
    "fields": [
      "properties.items.items.properties.matched",
      "properties.items.items.properties.mine",
      "properties.items.items.properties.awaitingMe"
    ]
  },
  "getWorkplaceItem output": {
    "fingerprint": "76f14b3eb40368ef2bc0652f763d003cff75d1ab7bafa2511a26d26e8fa4cf15",
    "fields": [
      "properties.photoRef"
    ]
  }
};
