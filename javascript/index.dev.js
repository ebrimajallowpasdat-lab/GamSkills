/*const ROLE_STORAGE_KEY = "gamskills-role";

function chooseRole(role){
    localStorage.setItem(ROLE_STORAGE_KEY, role);
    if (role === "client"){
        window.location.href = "/Pages/Signup_client.html";
    }
    else {
        window.location.href = "/Pages/signup.html";
    }
}
*/
document.addEventListener("DOMContentLoaded", function(){
    const rolePopup = document.getElementById("rolepopup");
    const profileLink = document.getElementById("profile-link");
    const selectedRole = localStorage.getItem(ROLE_STORAGE_KEY);

    if (rolePopup && !selectedRole) {
        rolePopup.style.display = "flex";
    }

    if (profileLink && selectedRole !== "worker") {
        profileLink.style.display = "none";
    }

    const signupLink = document.getElementById("signup-link");
    if (signupLink) {
        signupLink.href = selectedRole === "worker" ? "signup.html" : "Signup_client.html";
    }

    if (document.body.dataset.page === "profile" && selectedRole !== "worker") {
        window.location.replace("../index.html");
    } else if (document.body.dataset.page === "profile") {
        document.body.style.visibility = "visible";
    }
});