import {setupDestination} from "./onboarding-destination.js";

const next=new URLSearchParams(location.search).get("next");
document.getElementById("continue-without-clone").href=setupDestination(next,globalThis.rentakAccount?.mode);
