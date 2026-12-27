function checkIfOther(){
    let skill = document.getElementById('select-skill').value.toLowerCase();
    let form = document.getElementById('requestform');
    let noresult = document.getElementById('noresult');
    if (skill === "other") {
        form.style.display = "block";
        noresult.style.display = "none";
        document.querySelectorAll(".worker-box").forEach(card => {card.style.display = "none"});

        let loc = document.getElementById("search-skills").value;
        document.getElementById("reqlocation").value = loc;
        form.scrollIntoView({behavior: "smooth"})
    }
    else {
        form.style.display = "none";
    }
}

function searchWorker(event){
    if (event) event.preventDefault();

    let selectedSkill = document.getElementById('select-skill').value.toLowerCase();
    let typedLocation = document.getElementById("search-skills").value.toLowerCase().trim();

    if(selectedSkill === "other"){
        checkIfOther();
        return;
    }
    let cards = document.querySelectorAll(".worker-box");
    let noresult = document.getElementById("noresult");
    let found = false;

    if(selectedSkill === "" && typedLocation === "") {
        cards.forEach(card => card.style.display = "");
        noresult.style.display = "none";
        return;
    }
    cards.forEach(card => {
        let cardSkill = (card.getAttribute("data-skill") || "").toLowerCase();
        let cardLocation = (card.getAttribute("data-location") || "").toLowerCase();

        let skillMatch = (selectedSkill === "" || cardSkill === selectedSkill);
        let locationMatch = (typedLocation === "" || cardLocation.includes(typedLocation));
        

        if(skillMatch && locationMatch){
            card.style.display = "";
            found = true;
        }
        else {
            card.style.display = "none";
        }
    });
    if(!found){
        noresult.style.display = "block";
    }
    else{
        noresult.style.display = "none";
    }
}

function summitRequest(event){
    if (event) event.preventDefault();

    let name = document.getElementById("reqname").value.trim();
    let phone = document.getElementById("reqphone").value.trim();
    let skill = document.getElementById("reqskill").value.trim();
    let location = document.getElementById("reqlocation").value.trim();
    let successMessage = document.getElementById("succesMsg");

    if(name === "" || phone === "" || skill === "") {
        alert("please fill Name, phone and skill");
        return;
    }

    successMessage.style.display = "block";
    document.getElementById("reqname").value = "";
    document.getElementById("reqphone").value = "";
    document.getElementById("reqskill").value = "";
    document.getElementById("reqlocation").value = location;
}